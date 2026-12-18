'use client';

import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { MessageSquare, Users, Send, Smartphone, LogOut, Radio, Sparkles, BellRing } from 'lucide-react';
import { apiFetch, clearToken, disconnectSocket, getSocket, getToken } from '@/lib/api';

interface MeResponse {
  user: { id: string; email: string; name: string; role: string };
  workspace: { id: string; name: string; plan: string };
}

const navItems = [
  { href: '/inbox', label: 'Чаты (Inbox)', icon: MessageSquare },
  { href: '/escalations', label: 'Уточнения AI', icon: BellRing },
  { href: '/contacts', label: 'База и Чекер', icon: Users },
  { href: '/campaigns', label: 'Рассылки', icon: Send },
  { href: '/accounts', label: 'Аккаунты', icon: Smartphone },
  { href: '/ai', label: 'AI-ассистент', icon: Sparkles },
];

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const [me, setMe] = useState<MeResponse | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [unreadTotal, setUnreadTotal] = useState(0);
  const [pendingEscalations, setPendingEscalations] = useState(0);

  useEffect(() => {
    if (!getToken()) {
      router.replace('/login');
      return;
    }
    apiFetch<MeResponse>('/api/auth/me')
      .then(setMe)
      .catch(() => router.replace('/login'));

    const refreshUnread = () => {
      apiFetch<{ unreadCount: number }>('/api/conversations/unread-count')
        .then((r) => setUnreadTotal(r.unreadCount))
        .catch(() => {});
    };
    const refreshEscalations = () => {
      apiFetch<{ pendingCount: number }>('/api/ai/escalations/pending-count')
        .then((r) => setPendingEscalations(r.pendingCount))
        .catch(() => {});
    };
    refreshUnread();
    refreshEscalations();

    const sock = getSocket();
    if (!sock) return;
    setWsConnected(sock.connected);
    const onConnect = () => setWsConnected(true);
    const onDisconnect = () => setWsConnected(false);
    const onMessageNew = () => refreshUnread();
    const onEscChange = () => refreshEscalations();
    sock.on('connect', onConnect);
    sock.on('disconnect', onDisconnect);
    sock.on('message:new', onMessageNew);
    sock.on('escalation:new', onEscChange);
    sock.on('escalation:updated', onEscChange);
    sock.on('escalation:deleted', onEscChange);
    return () => {
      sock.off('connect', onConnect);
      sock.off('disconnect', onDisconnect);
      sock.off('message:new', onMessageNew);
      sock.off('escalation:new', onEscChange);
      sock.off('escalation:updated', onEscChange);
      sock.off('escalation:deleted', onEscChange);
    };
  }, [router, pathname]);

  const handleLogout = () => {
    disconnectSocket();
    clearToken();
    router.replace('/login');
  };

  return (
    <div className="flex h-screen overflow-hidden bg-[#090d16] text-slate-100">
      <aside className="flex w-64 flex-col border-r border-slate-800/80 bg-[#0d1321]">
        <div className="flex items-center gap-2.5 border-b border-slate-800/80 px-5 py-4">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 font-bold text-white shadow-lg shadow-indigo-600/20">
            DC
          </div>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-white">DashChat</div>
            <div className="truncate text-xs text-slate-400">
              {me?.workspace?.name || 'Загрузка...'}
            </div>
          </div>
        </div>

        <nav className="flex-1 space-y-1 p-3">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = pathname.startsWith(item.href);
            return (
              <Link
                key={item.href}
                href={item.href}
                className={`flex items-center justify-between rounded-xl px-3.5 py-2.5 text-sm font-medium transition ${
                  active
                    ? 'bg-indigo-600/20 text-indigo-300 ring-1 ring-indigo-500/30'
                    : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-100'
                }`}
              >
                <span className="flex items-center gap-3">
                  <Icon className="h-4 w-4" />
                  {item.label}
                </span>
                {item.href === '/inbox' && unreadTotal > 0 && (
                  <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-indigo-600 px-1.5 text-[11px] font-semibold text-white">
                    {unreadTotal > 99 ? '99+' : unreadTotal}
                  </span>
                )}
                {item.href === '/escalations' && pendingEscalations > 0 && (
                  <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-amber-500 px-1.5 text-[11px] font-bold text-slate-950">
                    {pendingEscalations > 99 ? '99+' : pendingEscalations}
                  </span>
                )}
              </Link>
            );
          })}
        </nav>

        <div className="border-t border-slate-800/80 p-4 space-y-3">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="flex items-center gap-1.5">
              <Radio className={`h-3.5 w-3.5 ${wsConnected ? 'text-emerald-400' : 'text-amber-400'}`} />
              {wsConnected ? 'Live подключён' : 'Переподключение...'}
            </span>
            <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
              {me?.workspace?.plan || 'PRO'}
            </span>
          </div>
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <div className="truncate text-xs font-medium text-slate-200">{me?.user?.name}</div>
              <div className="truncate text-[11px] text-slate-500">{me?.user?.email}</div>
            </div>
            <button
              onClick={handleLogout}
              title="Выйти"
              className="rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-rose-400"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        </div>
      </aside>

      <main className="flex-1 overflow-hidden">{children}</main>
    </div>
  );
}
