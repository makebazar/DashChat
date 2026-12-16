'use client';

import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import { Plus, Power, PowerOff, Trash2, Shield } from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch, getSocket } from '@/lib/api';

interface ChannelAccount {
  id: string;
  channel: 'WHATSAPP' | 'TELEGRAM' | 'MAX';
  label: string;
  phone: string | null;
  status:
    | 'DISCONNECTED'
    | 'CONNECTING'
    | 'QR_READY'
    | 'CODE_REQUIRED'
    | 'PASSWORD_REQUIRED'
    | 'CONNECTED'
    | 'ERROR';
  proxyUrl: string | null;
  dailyLimit: number;
  sentToday: number;
  lastQr: string | null;
  lastError: string | null;
}

export default function AccountsPage() {
  const [accounts, setAccounts] = useState<ChannelAccount[]>([]);
  const [showCreate, setShowCreate] = useState(false);
  const [channel, setChannel] = useState<'WHATSAPP' | 'TELEGRAM' | 'MAX'>('WHATSAPP');
  const [label, setLabel] = useState('');
  const [phone, setPhone] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [dailyLimit, setDailyLimit] = useState(200);
  const [codeInputs, setCodeInputs] = useState<Record<string, string>>({});
  const [passInputs, setPassInputs] = useState<Record<string, string>>({});

  const load = async () => {
    const list = await apiFetch<ChannelAccount[]>('/api/accounts');
    setAccounts(list);
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    const sock = getSocket();
    if (!sock) return;
    const onUpdated = (updated: ChannelAccount) => {
      setAccounts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
    };
    sock.on('account:updated', onUpdated);
    return () => {
      sock.off('account:updated', onUpdated);
    };
  }, []);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const created = await apiFetch<ChannelAccount>('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        channel,
        label,
        phone: phone.trim() || undefined,
        proxyUrl: proxyUrl.trim() || undefined,
        dailyLimit: Number(dailyLimit),
      }),
    });
    setAccounts((prev) => [created, ...prev]);
    setLabel('');
    setPhone('');
    setProxyUrl('');
    setShowCreate(false);
  };

  const handleConnect = async (acc: ChannelAccount) => {
    const updated = await apiFetch<ChannelAccount>(`/api/accounts/${acc.id}/connect`, {
      method: 'POST',
      body: JSON.stringify({ phone: acc.phone || undefined }),
    });
    setAccounts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
  };

  const handleDisconnect = async (id: string) => {
    const updated = await apiFetch<ChannelAccount>(`/api/accounts/${id}/disconnect`, {
      method: 'POST',
    });
    setAccounts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
  };

  const handleSubmitCode = async (id: string) => {
    const code = codeInputs[id];
    if (!code) return;
    await apiFetch(`/api/accounts/${id}/verify-code`, {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
    setCodeInputs((p) => ({ ...p, [id]: '' }));
  };

  const handleSubmitPassword = async (id: string) => {
    const password = passInputs[id];
    if (!password) return;
    await apiFetch(`/api/accounts/${id}/verify-password`, {
      method: 'POST',
      body: JSON.stringify({ password }),
    });
    setPassInputs((p) => ({ ...p, [id]: '' }));
  };

  const handleDelete = async (id: string) => {
    await apiFetch(`/api/accounts/${id}`, { method: 'DELETE' });
    setAccounts((prev) => prev.filter((a) => a.id !== id));
  };

  return (
    <AppShell>
      <div className="flex h-full flex-col overflow-auto p-6">
        <div className="mb-5 flex items-center justify-between">
          <div>
            <h1 className="text-xl font-semibold text-white">Рабочие аккаунты (WhatsApp, Telegram, MAX)</h1>
            <p className="text-xs text-slate-400">
              Подключите рабочие номера с индивидуальными прокси и дневными лимитами
            </p>
          </div>
          <button
            onClick={() => setShowCreate((v) => !v)}
            className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" />
            Добавить аккаунт
          </button>
        </div>

        {showCreate && (
          <form
            onSubmit={handleCreate}
            className="mb-6 rounded-2xl border border-slate-800 bg-[#0d1321] p-5 space-y-4"
          >
            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Мессенджер</label>
                <select
                  value={channel}
                  onChange={(e) => setChannel(e.target.value as 'WHATSAPP' | 'TELEGRAM' | 'MAX')}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                >
                  <option value="WHATSAPP">WhatsApp (QR-код)</option>
                  <option value="TELEGRAM">Telegram (QR-код или номер + код)</option>
                  <option value="MAX">MAX (QR-код)</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Название аккаунта</label>
                <input
                  required
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                  placeholder="Отдел продаж #1"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  Номер телефона {channel === 'TELEGRAM' ? '(пусто = вход по QR-коду)' : '(опционально)'}
                </label>
                <input
                  value={phone}
                  onChange={(e) => setPhone(e.target.value)}
                  placeholder="+79991234567"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Прокси (опционально)</label>
                <input
                  value={proxyUrl}
                  onChange={(e) => setProxyUrl(e.target.value)}
                  placeholder="socks5://user:pass@ip:port"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Дневной лимит сообщений</label>
                <input
                  type="number"
                  min={1}
                  value={dailyLimit}
                  onChange={(e) => setDailyLimit(Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                className="rounded-xl bg-indigo-600 px-5 py-2 text-sm font-medium text-white hover:bg-indigo-500"
              >
                Сохранить
              </button>
            </div>
          </form>
        )}

        <div className="grid gap-4 md:grid-cols-2">
          {accounts.length === 0 && (
            <div className="col-span-full rounded-2xl border border-slate-800 bg-[#0d1321] p-10 text-center text-sm text-slate-500">
              Рабочие аккаунты ещё не добавлены.
            </div>
          )}

          {accounts.map((acc) => (
            <div
              key={acc.id}
              className="rounded-2xl border border-slate-800/80 bg-[#0d1321] p-5 space-y-4"
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <span
                      className={`rounded px-2 py-0.5 text-[11px] font-bold ${
                        acc.channel === 'WHATSAPP'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : acc.channel === 'TELEGRAM'
                            ? 'bg-sky-500/20 text-sky-300'
                            : 'bg-purple-500/20 text-purple-300'
                      }`}
                    >
                      {acc.channel}
                    </span>
                    <h2 className="text-base font-semibold text-white">{acc.label}</h2>
                  </div>
                  <div className="mt-1 text-xs text-slate-400">
                    {acc.phone || 'Номер определится после подключения'} · Лимит: {acc.sentToday}/
                    {acc.dailyLimit} сегодня
                  </div>
                  {acc.proxyUrl && (
                    <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-500">
                      <Shield className="h-3 w-3" /> Прокси подключён
                    </div>
                  )}
                </div>

                <span
                  className={`rounded-full px-2.5 py-0.5 text-[11px] font-medium ${
                    acc.status === 'CONNECTED'
                      ? 'bg-emerald-500/20 text-emerald-300'
                      : acc.status === 'ERROR'
                        ? 'bg-rose-500/20 text-rose-300'
                        : 'bg-amber-500/20 text-amber-300'
                  }`}
                >
                  {acc.status}
                </span>
              </div>

              {acc.lastError && (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                  {acc.lastError}
                </div>
              )}

              {/* Live QR code for WhatsApp, Telegram & MAX */}
              {acc.status === 'QR_READY' && acc.lastQr && (
                <div className="flex flex-col items-center rounded-xl bg-white p-4">
                  <QRCodeSVG value={acc.lastQr} size={200} />
                  <p className="mt-2 text-center text-xs font-medium text-slate-700">
                    {acc.channel === 'TELEGRAM'
                      ? 'Отсканируйте в Telegram → Настройки → Устройства → Подключить устройство'
                      : acc.channel === 'MAX'
                        ? 'Отсканируйте в MAX → Настройки → Устройства → Подключить устройство'
                        : 'Отсканируйте в WhatsApp → Связанные устройства'}
                  </p>
                </div>
              )}

              {/* Telegram SMS / App Code input */}
              {acc.status === 'CODE_REQUIRED' && (
                <div className="flex gap-2">
                  <input
                    value={codeInputs[acc.id] || ''}
                    onChange={(e) => setCodeInputs((p) => ({ ...p, [acc.id]: e.target.value }))}
                    placeholder="Код из Telegram (например 12345)"
                    className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
                  />
                  <button
                    onClick={() => handleSubmitCode(acc.id)}
                    className="rounded-xl bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500"
                  >
                    Подтвердить
                  </button>
                </div>
              )}

              {/* Telegram 2FA Password input */}
              {acc.status === 'PASSWORD_REQUIRED' && (
                <div className="flex gap-2">
                  <input
                    type="password"
                    value={passInputs[acc.id] || ''}
                    onChange={(e) => setPassInputs((p) => ({ ...p, [acc.id]: e.target.value }))}
                    placeholder="Облачный пароль 2FA"
                    className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
                  />
                  <button
                    onClick={() => handleSubmitPassword(acc.id)}
                    className="rounded-xl bg-sky-600 px-4 py-2 text-xs font-medium text-white hover:bg-sky-500"
                  >
                    Войти
                  </button>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-1">
                {acc.status !== 'CONNECTED' ? (
                  <button
                    onClick={() => handleConnect(acc)}
                    className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500"
                  >
                    <Power className="h-3.5 w-3.5" /> Подключить
                  </button>
                ) : (
                  <button
                    onClick={() => handleDisconnect(acc.id)}
                    className="flex items-center gap-1.5 rounded-xl bg-slate-800 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
                  >
                    <PowerOff className="h-3.5 w-3.5" /> Отключить
                  </button>
                )}
                <button
                  onClick={() => handleDelete(acc.id)}
                  className="rounded-xl p-2 text-slate-500 hover:bg-slate-800 hover:text-rose-400"
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>
    </AppShell>
  );
}
