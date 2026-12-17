'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Send,
  Check,
  CheckCheck,
  AlertCircle,
  Clock,
  Search,
  Plus,
  Paperclip,
  RefreshCw,
  Volume2,
  VolumeX,
  X,
  FileText,
  PanelRight,
  Tag,
  Sparkles,
  Bot,
  Loader2,
} from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { API_URL, apiFetch, getSocket } from '@/lib/api';

interface Contact {
  id: string;
  phone: string;
  name: string | null;
  tags: string[];
  notes: string | null;
  aiMemory?: string[];
  hasWhatsApp: boolean | null;
  hasTelegram: boolean | null;
  hasMax: boolean | null;
  tgUsername: string | null;
}

interface AccountOption {
  id: string;
  channel: 'WHATSAPP' | 'TELEGRAM' | 'MAX';
  label: string;
  phone: string | null;
  status: string;
}

interface Conversation {
  id: string;
  channel: 'WHATSAPP' | 'TELEGRAM' | 'MAX';
  status: 'OPEN' | 'IN_PROGRESS' | 'CLOSED';
  aiEnabled?: boolean | null;
  unreadCount: number;
  lastMessage: string | null;
  lastMessageAt: string;
  contact: Contact;
  account: { id: string; label: string; channel: string; phone: string | null };
}

interface Message {
  id: string;
  conversationId: string;
  direction: 'INCOMING' | 'OUTGOING';
  body: string;
  mediaUrl?: string | null;
  mediaType?: string | null;
  mediaName?: string | null;
  status: 'PENDING' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
  error?: string | null;
  createdAt: string;
}

function playBeep() {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(880, ctx.currentTime);
    gain.gain.setValueAtTime(0.06, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.18);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.18);
  } catch {
    // ignore audio autoplay restrictions
  }
}

function formatDateSeparator(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  const sameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();

  if (sameDay(d, now)) return 'Сегодня';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (sameDay(d, yesterday)) return 'Вчера';
  return d.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
}

export default function InboxPage() {
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [accounts, setAccounts] = useState<AccountOption[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);

  // Filters
  const [filterChannel, setFilterChannel] = useState<string>('ALL');
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [search, setSearch] = useState('');
  const [soundEnabled, setSoundEnabled] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [showCrmPanel, setShowCrmPanel] = useState(true);

  // Composer
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [attachment, setAttachment] = useState<{
    base64: string;
    name: string;
    mime: string;
    isImage: boolean;
  } | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);

  // New chat modal
  const [showNewChat, setShowNewChat] = useState(false);
  const [newChatAccountId, setNewChatAccountId] = useState('');
  const [newChatPhone, setNewChatPhone] = useState('');
  const [newChatName, setNewChatName] = useState('');
  const [newChatText, setNewChatText] = useState('');
  const [creatingChat, setCreatingChat] = useState(false);

  // CRM sidebar state
  const [crmName, setCrmName] = useState('');
  const [crmNotes, setCrmNotes] = useState('');
  const [crmTags, setCrmTags] = useState<string[]>([]);
  const [crmMemory, setCrmMemory] = useState<string[]>([]);
  const [newTagInput, setNewTagInput] = useState('');
  const [newMemoryInput, setNewMemoryInput] = useState('');
  const [savingCrm, setSavingCrm] = useState(false);
  const [crmSavedMsg, setCrmSavedMsg] = useState('');

  const selected = useMemo(
    () => conversations.find((c) => c.id === selectedId) || null,
    [conversations, selectedId]
  );

  const loadConversations = async () => {
    const params = new URLSearchParams();
    if (filterChannel !== 'ALL') params.set('channel', filterChannel);
    if (unreadOnly) params.set('unreadOnly', 'true');
    if (search.trim()) params.set('search', search.trim());
    const qs = params.toString() ? `?${params.toString()}` : '';
    const list = await apiFetch<Conversation[]>(`/api/conversations${qs}`);
    setConversations(list);
  };

  useEffect(() => {
    apiFetch<AccountOption[]>('/api/accounts')
      .then((accs) => {
        setAccounts(accs);
        const firstConnected = accs.find((a) => a.status === 'CONNECTED') || accs[0];
        if (firstConnected) setNewChatAccountId(firstConnected.id);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadConversations();
    }, 150);
    return () => clearTimeout(timer);
  }, [filterChannel, unreadOnly, search]);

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
    if (selected) {
      setCrmName(selected.contact.name || '');
      setCrmNotes(selected.contact.notes || '');
      setCrmTags(selected.contact.tags || []);
      setCrmMemory(selected.contact.aiMemory || []);
      setCrmSavedMsg('');
    }
  }, [selected?.id, selected?.contact.aiMemory]);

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
      if (message.direction === 'INCOMING' && soundEnabled) {
        playBeep();
      }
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

    const onContactUpdated = (updatedContact: Contact) => {
      setConversations((prev) =>
        prev.map((c) => (c.contact.id === updatedContact.id ? { ...c, contact: updatedContact } : c))
      );
    };

    const onSynced = () => {
      setSyncing(false);
      loadConversations();
    };

    sock.on('message:new', onMessageNew);
    sock.on('message:updated', onMessageUpdated);
    sock.on('contact:updated', onContactUpdated);
    sock.on('conversations:synced', onSynced);
    return () => {
      sock.off('message:new', onMessageNew);
      sock.off('message:updated', onMessageUpdated);
      sock.off('contact:updated', onContactUpdated);
      sock.off('conversations:synced', onSynced);
    };
  }, [selectedId, soundEnabled]);

  const handleFileSelect = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) {
      alert('Максимальный размер файла — 8 МБ');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setAttachment({
          base64: reader.result,
          name: file.name,
          mime: file.type || 'application/octet-stream',
          isImage: file.type.startsWith('image/'),
        });
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSend = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!selectedId || (!draft.trim() && !attachment) || sending) return;
    setSending(true);
    try {
      const msg = await apiFetch<Message>(`/api/conversations/${selectedId}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          body: draft.trim(),
          ...(attachment
            ? {
                mediaBase64: attachment.base64,
                mediaName: attachment.name,
                mediaMime: attachment.mime,
              }
            : {}),
        }),
      });
      setDraft('');
      setAttachment(null);
      setMessages((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      setTimeout(() => bottomRef.current?.scrollIntoView({ behavior: 'smooth' }), 50);
    } finally {
      setSending(false);
    }
  };

  const [suggestingAi, setSuggestingAi] = useState(false);

  const handleAiSuggest = async () => {
    if (!selectedId || suggestingAi) return;
    setSuggestingAi(true);
    try {
      const res = await apiFetch<{ suggestion: string }>(`/api/conversations/${selectedId}/ai-suggest`, {
        method: 'POST',
      });
      if (res.suggestion) {
        setDraft(res.suggestion);
      }
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Не удалось сгенерировать ответ AI');
    } finally {
      setSuggestingAi(false);
    }
  };

  const handleToggleChatAi = async () => {
    if (!selected) return;
    const nextVal = selected.aiEnabled === false ? true : false;
    const updated = await apiFetch<Conversation>(`/api/conversations/${selected.id}/ai`, {
      method: 'PATCH',
      body: JSON.stringify({ aiEnabled: nextVal }),
    });
    setConversations((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
  };

  const handleStartNewChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newChatAccountId || !newChatPhone.trim()) return;
    setCreatingChat(true);
    try {
      const conv = await apiFetch<Conversation>('/api/conversations/start', {
        method: 'POST',
        body: JSON.stringify({
          accountId: newChatAccountId,
          phone: newChatPhone.trim(),
          name: newChatName.trim() || undefined,
          body: newChatText.trim() || undefined,
        }),
      });
      setConversations((prev) => [conv, ...prev.filter((c) => c.id !== conv.id)]);
      setSelectedId(conv.id);
      setShowNewChat(false);
      setNewChatPhone('');
      setNewChatName('');
      setNewChatText('');
    } finally {
      setCreatingChat(false);
    }
  };

  const handleSwitchChannelForContact = async (targetChannel: 'WHATSAPP' | 'TELEGRAM' | 'MAX') => {
    if (!selected) return;
    const acc =
      accounts.find((a) => a.channel === targetChannel && a.status === 'CONNECTED') ||
      accounts.find((a) => a.channel === targetChannel);
    if (!acc) {
      alert(`Нет добавленного рабочего аккаунта для ${targetChannel}`);
      return;
    }
    const conv = await apiFetch<Conversation>('/api/conversations/start', {
      method: 'POST',
      body: JSON.stringify({
        accountId: acc.id,
        phone: selected.contact.phone,
        name: selected.contact.name || undefined,
      }),
    });
    setConversations((prev) => [conv, ...prev.filter((c) => c.id !== conv.id)]);
    setSelectedId(conv.id);
  };

  const handleSyncChats = async () => {
    setSyncing(true);
    try {
      await apiFetch('/api/conversations/sync', { method: 'POST' });
      setTimeout(() => {
        setSyncing(false);
        loadConversations();
      }, 4000);
    } catch {
      setSyncing(false);
    }
  };

  const handleSaveCrm = async () => {
    if (!selected) return;
    setSavingCrm(true);
    setCrmSavedMsg('');
    try {
      const updatedContact = await apiFetch<Contact>(`/api/contacts/${selected.contact.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          name: crmName,
          notes: crmNotes,
          tags: crmTags,
          aiMemory: crmMemory,
        }),
      });
      setConversations((prev) =>
        prev.map((c) => (c.contact.id === updatedContact.id ? { ...c, contact: updatedContact } : c))
      );
      setCrmSavedMsg('Сохранено');
      setTimeout(() => setCrmSavedMsg(''), 2000);
    } finally {
      setSavingCrm(false);
    }
  };

  const addTag = () => {
    const t = newTagInput.trim();
    if (t && !crmTags.includes(t)) {
      setCrmTags((prev) => [...prev, t]);
    }
    setNewTagInput('');
  };

  const addMemoryFact = () => {
    const f = newMemoryInput.trim();
    if (f && !crmMemory.includes(f)) {
      setCrmMemory((prev) => [...prev, f]);
    }
    setNewMemoryInput('');
  };

  return (
    <AppShell>
      <div className="flex h-full overflow-hidden">
        {/* Left: Conversation List */}
        <div className="flex w-96 shrink-0 flex-col border-r border-slate-800/80 bg-[#0b101d]">
          <div className="border-b border-slate-800/80 p-3.5 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <h1 className="text-base font-semibold text-white">Чаты</h1>
              <div className="flex items-center gap-1.5">
                <button
                  onClick={() => setSoundEnabled((v) => !v)}
                  title={soundEnabled ? 'Звук уведомлений включён' : 'Звук уведомлений выключен'}
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
                >
                  {soundEnabled ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4" />}
                </button>
                <button
                  onClick={handleSyncChats}
                  disabled={syncing}
                  title="Синхронизировать недавние чаты из Telegram и MAX"
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white disabled:opacity-40"
                >
                  <RefreshCw className={`h-4 w-4 ${syncing ? 'animate-spin' : ''}`} />
                </button>
                <button
                  onClick={() => setShowNewChat((v) => !v)}
                  className="flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
                >
                  <Plus className="h-3.5 w-3.5" /> Написать
                </button>
              </div>
            </div>

            {showNewChat && (
              <form
                onSubmit={handleStartNewChat}
                className="rounded-xl border border-indigo-500/30 bg-slate-900/90 p-3 space-y-2"
              >
                <div className="flex items-center justify-between text-xs font-medium text-indigo-200">
                  <span>Новый диалог</span>
                  <button type="button" onClick={() => setShowNewChat(false)}>
                    <X className="h-3.5 w-3.5 text-slate-400" />
                  </button>
                </div>
                <select
                  required
                  value={newChatAccountId}
                  onChange={(e) => setNewChatAccountId(e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                >
                  {accounts.length === 0 && <option value="">Нет аккаунтов</option>}
                  {accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      [{a.channel}] {a.label} ({a.status === 'CONNECTED' ? 'онлайн' : a.status})
                    </option>
                  ))}
                </select>
                <input
                  required
                  value={newChatPhone}
                  onChange={(e) => setNewChatPhone(e.target.value)}
                  placeholder="Телефон клиента (+79991234567)"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                />
                <input
                  value={newChatName}
                  onChange={(e) => setNewChatName(e.target.value)}
                  placeholder="Имя (опционально)"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
                />
                <textarea
                  rows={2}
                  value={newChatText}
                  onChange={(e) => setNewChatText(e.target.value)}
                  placeholder="Первое сообщение (опционально)"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-white"
                />
                <button
                  type="submit"
                  disabled={creatingChat}
                  className="w-full rounded-lg bg-indigo-600 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {creatingChat ? 'Открываем...' : 'Начать чат'}
                </button>
              </form>
            )}

            {/* Search */}
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-slate-500" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Поиск по имени или номеру..."
                className="w-full rounded-xl border border-slate-800 bg-slate-900/90 py-2 pl-8 pr-3 text-xs text-white outline-none focus:border-indigo-500"
              />
            </div>

            {/* Channel filter tabs */}
            <div className="flex gap-1 text-xs">
              {(['ALL', 'WHATSAPP', 'TELEGRAM', 'MAX'] as const).map((ch) => (
                <button
                  key={ch}
                  onClick={() => setFilterChannel(ch)}
                  className={`flex-1 rounded-lg py-1.5 font-medium transition ${
                    filterChannel === ch
                      ? 'bg-indigo-600 text-white'
                      : 'bg-slate-800/70 text-slate-400 hover:text-white'
                  }`}
                >
                  {ch === 'ALL' ? 'Все' : ch === 'WHATSAPP' ? 'WA' : ch === 'TELEGRAM' ? 'TG' : 'MAX'}
                </button>
              ))}
            </div>

            {/* Unread toggle */}
            <div className="flex items-center justify-between gap-2 text-xs">
              <button
                onClick={() => setUnreadOnly((v) => !v)}
                className={`rounded-lg px-2.5 py-1 font-medium transition ${
                  unreadOnly
                    ? 'bg-indigo-600/25 text-indigo-300 ring-1 ring-indigo-500/40'
                    : 'bg-slate-800/60 text-slate-400 hover:text-white'
                }`}
              >
                Только непрочитанные
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-800/60">
            {conversations.length === 0 && (
              <div className="p-8 text-center text-xs text-slate-500">
                Диалогов не найдено. Нажмите «+ Написать», запустите рассылку или нажмите синхронизацию.
              </div>
            )}
            {conversations.map((conv) => (
              <button
                key={conv.id}
                onClick={() => setSelectedId(conv.id)}
                className={`w-full p-3.5 text-left transition ${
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
                  <span className="truncate">{conv.account.label}</span>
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

        {/* Center: Active Chat Window */}
        <div className="flex flex-1 flex-col bg-[#090d16] min-w-0">
          {!selected ? (
            <div className="flex flex-1 items-center justify-center text-sm text-slate-500">
              Выберите диалог слева или нажмите «+ Написать»
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between border-b border-slate-800/80 bg-[#0d1321] px-5 py-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="truncate text-sm font-semibold text-white">
                      {selected.contact.name || selected.contact.phone}
                    </h2>
                    <span className="text-xs text-slate-400">{selected.contact.phone}</span>
                  </div>
                  <div className="text-xs text-slate-500">
                    Канал: {selected.channel} · Аккаунт: {selected.account.label}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    onClick={handleToggleChatAi}
                    title="Включить или поставить на паузу AI-автоответчик для этого диалога"
                    className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition ${
                      selected.aiEnabled === false
                        ? 'bg-slate-800 text-slate-400 hover:text-white'
                        : 'bg-indigo-600/20 text-indigo-300 ring-1 ring-indigo-500/30 hover:bg-indigo-600/30'
                    }`}
                  >
                    <Bot className="h-3.5 w-3.5" />
                    {selected.aiEnabled === false ? 'AI: пауза' : 'AI: активен'}
                  </button>
                  <button
                    onClick={() => setShowCrmPanel((v) => !v)}
                    title="Карточка клиента"
                    className={`rounded-lg p-1.5 transition ${
                      showCrmPanel
                        ? 'bg-indigo-600/20 text-indigo-300'
                        : 'text-slate-400 hover:bg-slate-800 hover:text-white'
                    }`}
                  >
                    <PanelRight className="h-4 w-4" />
                  </button>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-2.5">
                {messages.map((msg, idx) => {
                  const isOut = msg.direction === 'OUTGOING';
                  const curLabel = formatDateSeparator(msg.createdAt);
                  const prevLabel = idx > 0 ? formatDateSeparator(messages[idx - 1].createdAt) : null;
                  const showDateSep = curLabel !== prevLabel;
                  const fullMediaUrl = msg.mediaUrl
                    ? msg.mediaUrl.startsWith('http')
                      ? msg.mediaUrl
                      : `${API_URL}${msg.mediaUrl}`
                    : null;

                  return (
                    <div key={msg.id}>
                      {showDateSep && (
                        <div className="my-3 flex justify-center">
                          <span className="rounded-full bg-slate-800/80 px-3 py-0.5 text-[11px] text-slate-400">
                            {curLabel}
                          </span>
                        </div>
                      )}
                      <div className={`flex ${isOut ? 'justify-end' : 'justify-start'}`}>
                        <div
                          className={`max-w-lg rounded-2xl px-4 py-2.5 text-sm ${
                            isOut
                              ? 'bg-indigo-600 text-white rounded-br-sm'
                              : 'bg-slate-800 text-slate-100 rounded-bl-sm'
                          }`}
                        >
                          {fullMediaUrl && msg.mediaType === 'image' && (
                            <a href={fullMediaUrl} target="_blank" rel="noreferrer" className="mb-2 block">
                              <img
                                src={fullMediaUrl}
                                alt={msg.mediaName || 'Фото'}
                                className="max-h-64 rounded-xl object-cover"
                              />
                            </a>
                          )}
                          {fullMediaUrl && msg.mediaType !== 'image' && (
                            <a
                              href={fullMediaUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="mb-2 flex items-center gap-2 rounded-xl bg-black/20 px-3 py-2 text-xs underline"
                            >
                              <FileText className="h-4 w-4 shrink-0" />
                              <span className="truncate">{msg.mediaName || 'Скачать файл'}</span>
                            </a>
                          )}
                          {msg.body && (
                            <div className="whitespace-pre-wrap break-words">{msg.body}</div>
                          )}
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
                    </div>
                  );
                })}
                <div ref={bottomRef} />
              </div>

              {/* Attachment preview */}
              {attachment && (
                <div className="flex items-center justify-between border-t border-slate-800 bg-[#0d1321] px-4 py-2 text-xs">
                  <div className="flex items-center gap-2.5 min-w-0">
                    {attachment.isImage ? (
                      <img
                        src={attachment.base64}
                        alt={attachment.name}
                        className="h-10 w-10 rounded-lg object-cover"
                      />
                    ) : (
                      <FileText className="h-5 w-5 text-indigo-400" />
                    )}
                    <span className="truncate text-slate-200">{attachment.name}</span>
                  </div>
                  <button
                    onClick={() => setAttachment(null)}
                    className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-rose-400"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}

              {/* Composer */}
              <form
                onSubmit={handleSend}
                className="flex items-end gap-2.5 border-t border-slate-800/80 bg-[#0d1321] p-3.5"
              >
                <label
                  title="Прикрепить фото или документ (до 8 МБ)"
                  className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border border-slate-700 bg-slate-900 text-slate-400 hover:border-indigo-500 hover:text-white"
                >
                  <Paperclip className="h-4 w-4" />
                  <input
                    type="file"
                    className="hidden"
                    onChange={(e) => {
                      handleFileSelect(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                </label>

                <button
                  type="button"
                  onClick={handleAiSuggest}
                  disabled={suggestingAi}
                  title="Сгенерировать черновик ответа через AI-ассистента"
                  className="flex h-10 shrink-0 items-center gap-1.5 rounded-xl border border-indigo-500/40 bg-indigo-600/15 px-3 text-xs font-medium text-indigo-200 hover:bg-indigo-600/25 disabled:opacity-50"
                >
                  {suggestingAi ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Sparkles className="h-4 w-4" />
                  )}
                  AI
                </button>

                <textarea
                  rows={1}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.shiftKey) {
                      e.preventDefault();
                      handleSend();
                    }
                  }}
                  placeholder="Написать сообщение... (Enter — отправить, Shift+Enter — перенос)"
                  className="max-h-32 min-h-[40px] flex-1 resize-none rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-sm text-white outline-none focus:border-indigo-500"
                />

                <button
                  type="submit"
                  disabled={sending || (!draft.trim() && !attachment)}
                  className="flex h-10 shrink-0 items-center gap-2 rounded-xl bg-indigo-600 px-4 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  <Send className="h-4 w-4" />
                  Отправить
                </button>
              </form>
            </>
          )}
        </div>

        {/* Right: Client CRM Card */}
        {selected && showCrmPanel && (
          <aside className="flex w-80 shrink-0 flex-col overflow-y-auto border-l border-slate-800/80 bg-[#0b101d] p-4 space-y-5">
            <div>
              <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                Карточка клиента
              </div>
              <div className="mt-3 space-y-3">
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">Имя</label>
                  <input
                    value={crmName}
                    onChange={(e) => setCrmName(e.target.value)}
                    placeholder="Имя клиента"
                    className="w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white outline-none focus:border-indigo-500"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-slate-400">Телефон</label>
                  <div className="rounded-lg border border-slate-800 bg-slate-950 px-3 py-1.5 font-mono text-xs text-slate-300">
                    {selected.contact.phone}
                  </div>
                </div>
              </div>
            </div>

            {/* Channel switcher */}
            <div>
              <div className="mb-2 text-[11px] font-medium text-slate-400">
                Каналы клиента (перейти в чат)
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {(['WHATSAPP', 'TELEGRAM', 'MAX'] as const).map((ch) => {
                  const has =
                    ch === 'WHATSAPP'
                      ? selected.contact.hasWhatsApp
                      : ch === 'TELEGRAM'
                        ? selected.contact.hasTelegram
                        : selected.contact.hasMax;
                  const isCurrent = selected.channel === ch;
                  return (
                    <button
                      key={ch}
                      onClick={() => handleSwitchChannelForContact(ch)}
                      className={`rounded-lg px-2 py-2 text-center text-xs font-medium transition ${
                        isCurrent
                          ? 'bg-indigo-600 text-white'
                          : has === true
                            ? 'bg-emerald-500/15 text-emerald-300 ring-1 ring-emerald-500/30 hover:bg-emerald-500/25'
                            : 'bg-slate-800/70 text-slate-400 hover:text-white'
                      }`}
                    >
                      {ch === 'WHATSAPP' ? 'WA' : ch === 'TELEGRAM' ? 'TG' : 'MAX'}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Tags */}
            <div>
              <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium text-slate-400">
                <Tag className="h-3.5 w-3.5" /> Теги
              </div>
              <div className="mb-2 flex flex-wrap gap-1.5">
                {crmTags.map((t) => (
                  <span
                    key={t}
                    className="inline-flex items-center gap-1 rounded-full bg-slate-800 px-2.5 py-0.5 text-xs text-slate-200"
                  >
                    {t}
                    <button
                      type="button"
                      onClick={() => setCrmTags((prev) => prev.filter((x) => x !== t))}
                      className="text-slate-400 hover:text-rose-400"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="flex gap-1.5">
                <input
                  value={newTagInput}
                  onChange={(e) => setNewTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addTag();
                    }
                  }}
                  placeholder="Новый тег..."
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-white"
                />
                <button
                  type="button"
                  onClick={addTag}
                  className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
                >
                  +
                </button>
              </div>
            </div>

            {/* AI Memory about client (Structured CRM Card) */}
            <div>
              <div className="mb-2 flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-300">
                  <Sparkles className="h-3.5 w-3.5" /> Карточка клиента (AI)
                </div>
                {crmMemory.length > 0 && (
                  <span className="text-[10px] text-slate-500">{crmMemory.length} пол.</span>
                )}
              </div>
              {crmMemory.length === 0 ? (
                <div className="mb-2 rounded-xl border border-dashed border-slate-800 p-2.5 text-[11px] text-slate-500">
                  AI автоматически заполнит структурированные поля из переписки (Авто, Услуга, Цена, Запись...).
                </div>
              ) : (
                <div className="mb-2 overflow-hidden rounded-xl border border-slate-800 bg-slate-900/70 divide-y divide-slate-800/80">
                  {crmMemory.map((fact, i) => {
                    const colonIdx = fact.indexOf(':');
                    const hasKey = colonIdx > 0 && colonIdx < 28;
                    const label = hasKey ? fact.slice(0, colonIdx).trim() : null;
                    const value = hasKey ? fact.slice(colonIdx + 1).trim() : fact;
                    return (
                      <div
                        key={i}
                        className="group flex items-start justify-between gap-2 px-3 py-2 text-xs hover:bg-slate-800/40"
                      >
                        <div className="min-w-0 flex-1">
                          {label && (
                            <div className="text-[10px] font-medium uppercase tracking-wide text-slate-400">
                              {label}
                            </div>
                          )}
                          <div className="break-words text-slate-100">{value}</div>
                        </div>
                        <button
                          type="button"
                          title="Удалить поле"
                          onClick={() => setCrmMemory((prev) => prev.filter((_, idx) => idx !== i))}
                          className="shrink-0 rounded p-0.5 text-slate-600 opacity-60 transition hover:bg-slate-800 hover:text-rose-400 group-hover:opacity-100"
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
              <div className="flex gap-1.5">
                <input
                  value={newMemoryInput}
                  onChange={(e) => setNewMemoryInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      addMemoryFact();
                    }
                  }}
                  placeholder="Поле: Значение (Авто: BMW X5)"
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-white"
                />
                <button
                  type="button"
                  onClick={addMemoryFact}
                  className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700"
                >
                  +
                </button>
              </div>
            </div>

            {/* Notes */}
            <div>
              <label className="mb-1.5 block text-[11px] font-medium text-slate-400">
                Заметки по клиенту
              </label>
              <textarea
                rows={4}
                value={crmNotes}
                onChange={(e) => setCrmNotes(e.target.value)}
                placeholder="Договорённости, заказ, сумма..."
                className="w-full rounded-xl border border-slate-700 bg-slate-900 p-2.5 text-xs text-white outline-none focus:border-indigo-500"
              />
            </div>

            <div className="flex items-center justify-between">
              <span className="text-xs text-emerald-400">{crmSavedMsg}</span>
              <button
                type="button"
                disabled={savingCrm}
                onClick={handleSaveCrm}
                className="rounded-xl bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {savingCrm ? 'Сохранение...' : 'Сохранить'}
              </button>
            </div>
          </aside>
        )}
      </div>
    </AppShell>
  );
}
