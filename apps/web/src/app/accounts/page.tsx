'use client';

import { useEffect, useState } from 'react';
import { QRCodeSVG } from 'qrcode.react';
import {
  Plus,
  Power,
  PowerOff,
  Trash2,
  Shield,
  Settings,
  UserCog,
  CheckCircle2,
  XCircle,
  Loader2,
  Upload,
  RefreshCw,
  Server,
  Copy,
  Check,
  X,
} from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch, getSocket } from '@/lib/api';

interface ProxyServer {
  id: string;
  url: string;
  label: string | null;
  isAlive: boolean;
  latencyMs: number | null;
  country: string | null;
  failCount: number;
  lastCheckedAt: string | null;
  lastError: string | null;
}

interface VpsProvisionResult {
  socks5Url: string;
  httpUrl: string | null;
  osInfo: string;
  bbrEnabled: boolean;
}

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

interface ProxyTestResult {
  ok: boolean;
  ip?: string;
  country?: string;
  city?: string;
  latencyMs?: number;
  error?: string;
}

export default function AccountsPage() {
  const [accounts, setAccounts] = useState<ChannelAccount[]>([]);
  const [proxies, setProxies] = useState<ProxyServer[]>([]);
  const [showProxyPool, setShowProxyPool] = useState(false);
  const [newProxyUrls, setNewProxyUrls] = useState('');
  const [addingProxies, setAddingProxies] = useState(false);
  const [checkingProxies, setCheckingProxies] = useState(false);
  const [showVpsProvision, setShowVpsProvision] = useState(false);
  const [vpsHost, setVpsHost] = useState('');
  const [vpsPort, setVpsPort] = useState('22');
  const [vpsUser, setVpsUser] = useState('root');
  const [vpsPassword, setVpsPassword] = useState('');
  const [vpsAllowedIp, setVpsAllowedIp] = useState('');
  const [vpsIncludeHttp, setVpsIncludeHttp] = useState(false);
  const [provisioningVps, setProvisioningVps] = useState(false);
  const [vpsError, setVpsError] = useState<string | null>(null);
  const [vpsResult, setVpsResult] = useState<VpsProvisionResult | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [channel, setChannel] = useState<'WHATSAPP' | 'TELEGRAM' | 'MAX'>('WHATSAPP');
  const [label, setLabel] = useState('');
  const [phone, setPhone] = useState('');
  const [proxyUrl, setProxyUrl] = useState('');
  const [dailyLimit, setDailyLimit] = useState(200);
  const [createProxyTest, setCreateProxyTest] = useState<ProxyTestResult | null>(null);
  const [testingCreateProxy, setTestingCreateProxy] = useState(false);

  const [codeInputs, setCodeInputs] = useState<Record<string, string>>({});
  const [passInputs, setPassInputs] = useState<Record<string, string>>({});

  // Settings panel state per account
  const [editingSettingsId, setEditingSettingsId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editPhone, setEditPhone] = useState('');
  const [editProxy, setEditProxy] = useState('');
  const [editLimit, setEditLimit] = useState(200);
  const [editReconnect, setEditReconnect] = useState(true);
  const [editProxyTest, setEditProxyTest] = useState<ProxyTestResult | null>(null);
  const [testingEditProxy, setTestingEditProxy] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  // Profile editor state per account
  const [editingProfileId, setEditingProfileId] = useState<string | null>(null);
  const [loadingProfile, setLoadingProfile] = useState(false);
  const [profFirstName, setProfFirstName] = useState('');
  const [profLastName, setProfLastName] = useState('');
  const [profBio, setProfBio] = useState('');
  const [profUsername, setProfUsername] = useState('');
  const [currentAvatarUrl, setCurrentAvatarUrl] = useState('');
  const [profAvatar, setProfAvatar] = useState<string | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileFeedback, setProfileFeedback] = useState<
    Record<string, { ok: boolean; text: string }>
  >({});

  const load = async () => {
    const [list, proxyList] = await Promise.all([
      apiFetch<ChannelAccount[]>('/api/accounts'),
      apiFetch<ProxyServer[]>('/api/proxies').catch(() => []),
    ]);
    setAccounts(list);
    setProxies(proxyList);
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
    const onProfileData = (data: {
      accountId: string;
      firstName?: string;
      lastName?: string;
      bio?: string;
      username?: string;
      avatarUrl?: string;
      error?: string | null;
    }) => {
      if (data.accountId !== editingProfileId) return;
      setLoadingProfile(false);
      if (data.error) {
        setProfileFeedback((prev) => ({
          ...prev,
          [data.accountId]: { ok: false, text: data.error || 'Ошибка загрузки профиля' },
        }));
        return;
      }
      setProfFirstName(data.firstName || '');
      setProfLastName(data.lastName || '');
      setProfBio(data.bio || '');
      setProfUsername(data.username || '');
      setCurrentAvatarUrl(data.avatarUrl || '');
    };
    const onProfileResult = (res: { accountId: string; ok: boolean; error?: string | null }) => {
      setSavingProfile(false);
      setProfileFeedback((prev) => ({
        ...prev,
        [res.accountId]: res.ok
          ? { ok: true, text: 'Профиль успешно обновлён!' }
          : { ok: false, text: res.error || 'Не удалось обновить профиль' },
      }));
    };
    sock.on('account:updated', onUpdated);
    sock.on('account:profile_data', onProfileData);
    sock.on('account:profile_result', onProfileResult);
    return () => {
      sock.off('account:updated', onUpdated);
      sock.off('account:profile_data', onProfileData);
      sock.off('account:profile_result', onProfileResult);
    };
  }, [editingProfileId]);

  const runProxyTest = async (url: string, target: 'create' | 'edit') => {
    if (!url.trim()) return;
    if (target === 'create') {
      setTestingCreateProxy(true);
      setCreateProxyTest(null);
    } else {
      setTestingEditProxy(true);
      setEditProxyTest(null);
    }
    try {
      const res = await apiFetch<ProxyTestResult>('/api/accounts/test-proxy', {
        method: 'POST',
        body: JSON.stringify({ proxyUrl: url.trim() }),
      });
      if (target === 'create') setCreateProxyTest(res);
      else setEditProxyTest(res);
    } catch (err) {
      const fail = { ok: false, error: err instanceof Error ? err.message : 'Ошибка проверки' };
      if (target === 'create') setCreateProxyTest(fail);
      else setEditProxyTest(fail);
    } finally {
      if (target === 'create') setTestingCreateProxy(false);
      else setTestingEditProxy(false);
    }
  };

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
    setCreateProxyTest(null);
    setShowCreate(false);
  };

  const openSettings = (acc: ChannelAccount) => {
    if (editingSettingsId === acc.id) {
      setEditingSettingsId(null);
      return;
    }
    setEditingProfileId(null);
    setEditingSettingsId(acc.id);
    setEditLabel(acc.label);
    setEditPhone(acc.phone || '');
    setEditProxy(acc.proxyUrl || '');
    setEditLimit(acc.dailyLimit);
    setEditReconnect(acc.status === 'CONNECTED' || acc.status === 'ERROR');
    setEditProxyTest(null);
  };

  const handleSaveSettings = async (acc: ChannelAccount) => {
    setSavingSettings(true);
    try {
      const updated = await apiFetch<ChannelAccount>(`/api/accounts/${acc.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          label: editLabel,
          phone: editPhone.trim() || null,
          proxyUrl: editProxy.trim() || null,
          dailyLimit: Number(editLimit),
          reconnect: editReconnect,
        }),
      });
      setAccounts((prev) => prev.map((a) => (a.id === updated.id ? updated : a)));
      setEditingSettingsId(null);
    } finally {
      setSavingSettings(false);
    }
  };

  const openProfile = async (acc: ChannelAccount) => {
    if (editingProfileId === acc.id) {
      setEditingProfileId(null);
      return;
    }
    setEditingSettingsId(null);
    setEditingProfileId(acc.id);
    setLoadingProfile(true);
    setProfFirstName('');
    setProfLastName('');
    setProfBio('');
    setProfUsername('');
    setCurrentAvatarUrl('');
    setProfAvatar(null);
    setProfileFeedback((prev) => {
      const next = { ...prev };
      delete next[acc.id];
      return next;
    });
    try {
      await apiFetch(`/api/accounts/${acc.id}/profile`);
    } catch (err) {
      setLoadingProfile(false);
      setProfileFeedback((prev) => ({
        ...prev,
        [acc.id]: { ok: false, text: err instanceof Error ? err.message : 'Ошибка загрузки профиля' },
      }));
    }
  };

  const handleAvatarFile = (file: File | undefined) => {
    if (!file) return;
    if (file.size > 2.5 * 1024 * 1024) {
      alert('Файл слишком большой (максимум 2.5 МБ)');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setProfAvatar(reader.result);
      }
    };
    reader.readAsDataURL(file);
  };

  const handleSaveProfile = async (acc: ChannelAccount) => {
    setSavingProfile(true);
    setProfileFeedback((prev) => ({
      ...prev,
      [acc.id]: { ok: true, text: 'Отправляем изменения в мессенджер...' },
    }));
    try {
      await apiFetch(`/api/accounts/${acc.id}/profile`, {
        method: 'POST',
        body: JSON.stringify({
          ...(profFirstName.trim() ? { firstName: profFirstName.trim() } : {}),
          ...(profLastName.trim() ? { lastName: profLastName.trim() } : {}),
          ...(profBio.trim() ? { bio: profBio.trim() } : {}),
          ...(profAvatar ? { avatarBase64: profAvatar } : {}),
        }),
      });
    } catch (err) {
      setSavingProfile(false);
      setProfileFeedback((prev) => ({
        ...prev,
        [acc.id]: { ok: false, text: err instanceof Error ? err.message : 'Ошибка запроса' },
      }));
    }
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

  const handleAddProxies = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProxyUrls.trim() || addingProxies) return;
    setAddingProxies(true);
    try {
      await apiFetch<ProxyServer[]>('/api/proxies', {
        method: 'POST',
        body: JSON.stringify({ urls: newProxyUrls }),
      });
      setNewProxyUrls('');
      const refreshed = await apiFetch<ProxyServer[]>('/api/proxies');
      setProxies(refreshed);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Не удалось добавить прокси');
    } finally {
      setAddingProxies(false);
    }
  };

  const handleCheckAllProxies = async () => {
    setCheckingProxies(true);
    try {
      const updated = await apiFetch<ProxyServer[]>('/api/proxies/check-all', {
        method: 'POST',
      });
      setProxies(updated);
    } finally {
      setCheckingProxies(false);
    }
  };

  const handleDeleteProxy = async (id: string) => {
    await apiFetch(`/api/proxies/${id}`, { method: 'DELETE' });
    setProxies((prev) => prev.filter((p) => p.id !== id));
  };

  const handleCopyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey(null), 1500);
    } catch {
      // ignore
    }
  };

  const handleProvisionVps = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vpsHost.trim() || !vpsUser.trim() || !vpsPassword || provisioningVps) return;
    setProvisioningVps(true);
    setVpsError(null);
    setVpsResult(null);
    try {
      const data = await apiFetch<VpsProvisionResult & { proxies?: ProxyServer[] }>(
        '/api/proxies/provision-vps',
        {
          method: 'POST',
          body: JSON.stringify({
            host: vpsHost.trim(),
            sshPort: Number(vpsPort) || 22,
            username: vpsUser.trim(),
            password: vpsPassword,
            allowedIp: vpsAllowedIp.trim() || undefined,
            includeHttp: vpsIncludeHttp,
          }),
        }
      );
      setVpsResult({
        socks5Url: data.socks5Url,
        httpUrl: data.httpUrl || null,
        osInfo: data.osInfo || 'Ubuntu',
        bbrEnabled: Boolean(data.bbrEnabled),
      });
      setVpsPassword('');
      const refreshed = await apiFetch<ProxyServer[]>('/api/proxies');
      setProxies(refreshed);
    } catch (err) {
      setVpsError(err instanceof Error ? err.message : 'Не удалось развернуть прокси на VPS');
    } finally {
      setProvisioningVps(false);
    }
  };

  const renderProxyTestBadge = (res: ProxyTestResult | null) => {
    if (!res) return null;
    if (res.ok) {
      return (
        <div className="mt-1.5 flex items-center gap-1.5 text-xs text-emerald-300">
          <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
          <span>
            Работает · {res.ip} ({res.country || '?'}
            {res.city ? `, ${res.city}` : ''}) · {res.latencyMs} мс
          </span>
        </div>
      );
    }
    return (
      <div className="mt-1.5 flex items-center gap-1.5 text-xs text-rose-300">
        <XCircle className="h-3.5 w-3.5 shrink-0" />
        <span className="truncate">{res.error || 'Прокси не отвечает'}</span>
      </div>
    );
  };

  const aliveProxiesCount = proxies.filter((p) => p.isAlive).length;

  return (
    <AppShell>
      <div className="flex h-full flex-col overflow-auto p-6">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-xl font-semibold text-white">Рабочие аккаунты (WhatsApp, Telegram, MAX)</h1>
            <p className="text-xs text-slate-400">
              Авто-переподключение при обрывах, пул резервных прокси и гарантированная доставка сообщений AI
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowProxyPool((v) => !v)}
              className={`flex items-center gap-2 rounded-xl border px-3.5 py-2 text-sm font-medium transition ${
                showProxyPool
                  ? 'border-emerald-500/50 bg-emerald-500/15 text-emerald-200'
                  : 'border-slate-700 bg-slate-900 text-slate-200 hover:bg-slate-800'
              }`}
            >
              <Shield className="h-4 w-4 text-emerald-400" />
              Пул прокси ({aliveProxiesCount}/{proxies.length})
            </button>
            <button
              onClick={() => setShowCreate((v) => !v)}
              className="flex items-center gap-2 rounded-xl bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-4 w-4" />
              Добавить аккаунт
            </button>
          </div>
        </div>

        {showProxyPool && (
          <div className="mb-6 rounded-2xl border border-emerald-500/30 bg-[#0d1321] p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="flex items-center gap-2 text-sm font-semibold text-white">
                  <Shield className="h-4 w-4 text-emerald-400" />
                  Пул резервных прокси (авто-переключение при обрыве)
                </div>
                <p className="mt-0.5 text-xs text-slate-400">
                  Watchdog проверяет прокси каждые 2 минуты. Если прокси аккаунта умрёт — система сама переключит
                  аккаунт на живой резервный прокси, поднимет сессию без QR и доотправит все ожидающие ответы AI.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setShowVpsProvision((v) => !v);
                    setVpsError(null);
                  }}
                  className={`flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                    showVpsProvision
                      ? 'border border-indigo-500/50 bg-indigo-500/20 text-indigo-200'
                      : 'bg-indigo-600 text-white hover:bg-indigo-500'
                  }`}
                >
                  <Server className="h-3.5 w-3.5" />
                  {showVpsProvision ? 'Скрыть настройку VPS' : 'Создать прокси на VPS'}
                </button>
                <button
                  type="button"
                  onClick={handleCheckAllProxies}
                  disabled={checkingProxies || proxies.length === 0}
                  className="flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${checkingProxies ? 'animate-spin' : ''}`} />
                  {checkingProxies ? 'Проверка...' : 'Проверить все'}
                </button>
              </div>
            </div>

            {showVpsProvision && (
              <form
                onSubmit={handleProvisionVps}
                className="rounded-xl border border-indigo-500/30 bg-indigo-950/25 p-4 space-y-3"
              >
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="flex items-center gap-1.5 text-xs font-semibold text-indigo-200">
                      <Server className="h-3.5 w-3.5 text-indigo-400" />
                      Автоматическое создание прокси на своём VPS (Ubuntu 22 / 24 / 25)
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-400 leading-relaxed">
                      Ставит <b className="text-slate-200">gost v3</b> (SOCKS5 + UDP), генерирует случайный высокий порт
                      (25000–58999) и сложный пароль, включает <b className="text-slate-200">TCP BBR</b> (устойчивость к ТСПУ/DPI в РФ),
                      удалённый DNS (1.1.1.1 / 8.8.8.8), приоритет IPv4 и сразу добавляет прокси в пул. Пароль от VPS{' '}
                      <b className="text-slate-200">не сохраняется</b>.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowVpsProvision(false)}
                    className="rounded-lg p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                  <div>
                    <label className="mb-1 block text-[11px] text-slate-400">IP-адрес VPS *</label>
                    <input
                      required
                      value={vpsHost}
                      onChange={(e) => setVpsHost(e.target.value)}
                      placeholder="45.12.34.56"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-slate-400">SSH порт</label>
                    <input
                      type="number"
                      min={1}
                      max={65535}
                      value={vpsPort}
                      onChange={(e) => setVpsPort(e.target.value)}
                      placeholder="22"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-slate-400">Логин *</label>
                    <input
                      required
                      value={vpsUser}
                      onChange={(e) => setVpsUser(e.target.value)}
                      placeholder="root"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white outline-none focus:border-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="mb-1 block text-[11px] text-slate-400">Пароль SSH *</label>
                    <input
                      required
                      type="password"
                      value={vpsPassword}
                      onChange={(e) => setVpsPassword(e.target.value)}
                      placeholder="••••••••••••"
                      autoComplete="new-password"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white outline-none focus:border-indigo-500"
                    />
                  </div>
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2 items-end">
                  <div>
                    <label className="mb-1 block text-[11px] text-slate-400">
                      Ограничить доступ только с IP (опционально, макс. защита от DPI-проб)
                    </label>
                    <input
                      value={vpsAllowedIp}
                      onChange={(e) => setVpsAllowedIp(e.target.value)}
                      placeholder="Напр. IP сервера DashChat (194.87.161.199) или пусто"
                      className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-xs text-white outline-none focus:border-indigo-500"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex cursor-pointer select-none items-center gap-2 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        checked={vpsIncludeHttp}
                        onChange={(e) => setVpsIncludeHttp(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-900 text-indigo-500"
                      />
                      Также поднять HTTP CONNECT
                    </label>

                    <button
                      type="submit"
                      disabled={provisioningVps || !vpsHost.trim() || !vpsUser.trim() || !vpsPassword}
                      className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                    >
                      {provisioningVps ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          Настраиваем VPS (15–30 сек)...
                        </>
                      ) : (
                        <>
                          <Server className="h-3.5 w-3.5" />
                          Развернуть прокси
                        </>
                      )}
                    </button>
                  </div>
                </div>

                {vpsError && (
                  <div className="flex items-center gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    <XCircle className="h-4 w-4 shrink-0" />
                    <span>{vpsError}</span>
                  </div>
                )}

                {vpsResult && (
                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 p-3 space-y-2 text-xs">
                    <div className="flex flex-wrap items-center gap-2 text-emerald-300 font-medium">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>Прокси успешно развёрнут и добавлен в пул!</span>
                      <span className="rounded bg-slate-900 px-2 py-0.5 text-[10px] text-slate-300">
                        {vpsResult.osInfo}
                      </span>
                      <span
                        className={`rounded px-2 py-0.5 text-[10px] ${
                          vpsResult.bbrEnabled
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-amber-500/20 text-amber-300'
                        }`}
                      >
                        {vpsResult.bbrEnabled ? 'TCP BBR активен' : 'BBR не поддерживается ядром'}
                      </span>
                    </div>

                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-950/80 px-2.5 py-1.5">
                        <span className="truncate font-mono text-[11px] text-slate-200">
                          {vpsResult.socks5Url}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleCopyText('vps-socks5', vpsResult.socks5Url)}
                          className="flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800"
                        >
                          {copiedKey === 'vps-socks5' ? (
                            <>
                              <Check className="h-3 w-3 text-emerald-400" /> Скопировано
                            </>
                          ) : (
                            <>
                              <Copy className="h-3 w-3" /> Копировать
                            </>
                          )}
                        </button>
                      </div>
                      {vpsResult.httpUrl && (
                        <div className="flex items-center justify-between gap-2 rounded-lg bg-slate-950/80 px-2.5 py-1.5">
                          <span className="truncate font-mono text-[11px] text-slate-200">
                            {vpsResult.httpUrl}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleCopyText('vps-http', vpsResult.httpUrl!)}
                            className="flex shrink-0 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 text-[11px] text-slate-200 hover:bg-slate-800"
                          >
                            {copiedKey === 'vps-http' ? (
                              <>
                                <Check className="h-3 w-3 text-emerald-400" /> Скопировано
                              </>
                            ) : (
                              <>
                                <Copy className="h-3 w-3" /> Копировать
                              </>
                            )}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </form>
            )}

            <form onSubmit={handleAddProxies} className="flex flex-col gap-2 md:flex-row">
              <textarea
                rows={2}
                value={newProxyUrls}
                onChange={(e) => setNewProxyUrls(e.target.value)}
                placeholder="Вставьте один или несколько прокси (каждый с новой строки):&#10;socks5://user:pass@1.2.3.4:1080"
                className="flex-1 rounded-xl border border-slate-700 bg-slate-950 p-2.5 text-xs text-white outline-none focus:border-emerald-500"
              />
              <button
                type="submit"
                disabled={addingProxies || !newProxyUrls.trim()}
                className="flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {addingProxies ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Plus className="h-3.5 w-3.5" />}
                {addingProxies ? 'Проверка и добавление...' : 'Добавить в пул'}
              </button>
            </form>

            {proxies.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-500">
                Пул пуст. Нажмите «Создать прокси на VPS» выше или добавьте готовые SOCKS5/HTTP прокси вручную.
              </div>
            ) : (
              <div className="overflow-hidden rounded-xl border border-slate-800 bg-slate-950/70 divide-y divide-slate-800/80">
                {proxies.map((p) => (
                  <div key={p.id} className="flex items-center justify-between gap-3 px-3.5 py-2.5 text-xs">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          p.isAlive ? 'bg-emerald-400' : 'bg-rose-500'
                        }`}
                      />
                      <span className="truncate font-mono text-slate-200">{p.url}</span>
                      {p.country && (
                        <span className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300">
                          {p.country}
                        </span>
                      )}
                      {p.isAlive && p.latencyMs != null && (
                        <span className="text-[11px] text-emerald-400">{p.latencyMs} мс</span>
                      )}
                      {!p.isAlive && (
                        <span className="truncate text-[11px] text-rose-400">
                          {p.lastError || 'Не отвечает'}
                        </span>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => handleCopyText(p.id, p.url)}
                        title="Скопировать прокси"
                        className="rounded-lg p-1 text-slate-500 hover:bg-slate-800 hover:text-slate-200"
                      >
                        {copiedKey === p.id ? (
                          <Check className="h-3.5 w-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteProxy(p.id)}
                        className="rounded-lg p-1 text-slate-500 hover:bg-slate-800 hover:text-rose-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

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
                <div className="flex gap-1.5">
                  <input
                    value={proxyUrl}
                    onChange={(e) => {
                      setProxyUrl(e.target.value);
                      setCreateProxyTest(null);
                    }}
                    placeholder="socks5://user:pass@ip:port"
                    className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-white"
                  />
                  <button
                    type="button"
                    disabled={testingCreateProxy || !proxyUrl.trim()}
                    onClick={() => runProxyTest(proxyUrl, 'create')}
                    className="rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                  >
                    {testingCreateProxy ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Тест'}
                  </button>
                </div>
                {renderProxyTestBadge(createProxyTest)}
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

          {accounts.map((acc) => {
            const feedback = profileFeedback[acc.id];
            return (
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
                    <div className="mt-1 flex items-center gap-1 text-[11px] text-slate-500">
                      <Shield className="h-3 w-3" />
                      {acc.proxyUrl ? `Прокси: ${acc.proxyUrl}` : 'Без прокси (прямое подключение)'}
                    </div>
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

                {/* Inline Settings & Proxy Editor */}
                {editingSettingsId === acc.id && (
                  <div className="rounded-xl border border-slate-700/80 bg-slate-900/70 p-4 space-y-3">
                    <div className="text-xs font-semibold text-slate-200">
                      Настройки аккаунта и прокси
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div>
                        <label className="mb-1 block text-[11px] text-slate-400">Название</label>
                        <input
                          value={editLabel}
                          onChange={(e) => setEditLabel(e.target.value)}
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                        />
                      </div>
                      <div>
                        <label className="mb-1 block text-[11px] text-slate-400">Дневной лимит</label>
                        <input
                          type="number"
                          min={1}
                          value={editLimit}
                          onChange={(e) => setEditLimit(Number(e.target.value))}
                          className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">
                        Прокси (пусто = без прокси)
                      </label>
                      <div className="flex gap-1.5">
                        <input
                          value={editProxy}
                          onChange={(e) => {
                            setEditProxy(e.target.value);
                            setEditProxyTest(null);
                          }}
                          placeholder="socks5://user:pass@ip:port"
                          className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                        />
                        <button
                          type="button"
                          disabled={testingEditProxy || !editProxy.trim()}
                          onClick={() => runProxyTest(editProxy, 'edit')}
                          className="rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40"
                        >
                          {testingEditProxy ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            'Проверить'
                          )}
                        </button>
                      </div>
                      {renderProxyTestBadge(editProxyTest)}
                    </div>
                    <label className="flex items-center gap-2 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        checked={editReconnect}
                        onChange={(e) => setEditReconnect(e.target.checked)}
                        className="rounded border-slate-600 bg-slate-950"
                      />
                      Переподключить аккаунт сразу с новыми настройками
                    </label>
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingSettingsId(null)}
                        className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700"
                      >
                        Отмена
                      </button>
                      <button
                        type="button"
                        disabled={savingSettings}
                        onClick={() => handleSaveSettings(acc)}
                        className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                      >
                        {savingSettings ? 'Сохранение...' : 'Сохранить'}
                      </button>
                    </div>
                  </div>
                )}

                {/* Inline Profile Editor */}
                {editingProfileId === acc.id && (
                  <div className="rounded-xl border border-indigo-500/30 bg-slate-900/70 p-4 space-y-3">
                    <div className="flex items-center justify-between">
                      <div className="text-xs font-semibold text-indigo-200">
                        Редактирование профиля в {acc.channel}
                      </div>
                      {loadingProfile && (
                        <span className="flex items-center gap-1.5 text-[11px] text-slate-400">
                          <Loader2 className="h-3 w-3 animate-spin" /> Загружаем текущий профиль...
                        </span>
                      )}
                    </div>

                    {/* Current profile summary */}
                    {!loadingProfile && (currentAvatarUrl || profFirstName || profUsername) && (
                      <div className="flex items-center gap-3 rounded-lg border border-slate-800 bg-slate-950/70 p-2.5">
                        {profAvatar || currentAvatarUrl ? (
                          <img
                            src={profAvatar || currentAvatarUrl}
                            alt="Аватар"
                            className="h-11 w-11 rounded-full object-cover ring-1 ring-slate-700"
                          />
                        ) : (
                          <div className="flex h-11 w-11 items-center justify-center rounded-full bg-slate-800 text-xs font-bold text-slate-300">
                            {(profFirstName || acc.label).slice(0, 2).toUpperCase()}
                          </div>
                        )}
                        <div className="min-w-0">
                          <div className="truncate text-xs font-medium text-white">
                            {[profFirstName, profLastName].filter(Boolean).join(' ') || 'Без имени'}
                            {profUsername && (
                              <span className="ml-1.5 text-sky-400">@{profUsername}</span>
                            )}
                          </div>
                          <div className="truncate text-[11px] text-slate-400">
                            {profBio || 'Описание / статус не заданы'}
                          </div>
                        </div>
                      </div>
                    )}

                    {acc.channel !== 'WHATSAPP' ? (
                      <>
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div>
                            <label className="mb-1 block text-[11px] text-slate-400">Имя</label>
                            <input
                              value={profFirstName}
                              onChange={(e) => setProfFirstName(e.target.value)}
                              placeholder="Иван · Менеджер"
                              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                            />
                          </div>
                          <div>
                            <label className="mb-1 block text-[11px] text-slate-400">Фамилия</label>
                            <input
                              value={profLastName}
                              onChange={(e) => setProfLastName(e.target.value)}
                              placeholder="Опционально"
                              className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                            />
                          </div>
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-slate-400">
                            Описание / О себе (Bio)
                          </label>
                          <textarea
                            rows={2}
                            value={profBio}
                            onChange={(e) => setProfBio(e.target.value)}
                            placeholder="Отвечаем с 9:00 до 19:00 · site.ru"
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-white"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block text-[11px] text-slate-400">
                            Новая аватарка
                          </label>
                          <div className="flex items-center gap-3">
                            {(profAvatar || currentAvatarUrl) && (
                              <img
                                src={profAvatar || currentAvatarUrl}
                                alt="Preview"
                                className="h-10 w-10 rounded-full object-cover ring-1 ring-slate-700"
                              />
                            )}
                            <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700">
                              <Upload className="h-3.5 w-3.5" />
                              Выбрать фото
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={(e) => handleAvatarFile(e.target.files?.[0])}
                              />
                            </label>
                          </div>
                        </div>
                      </>
                    ) : (
                      <>
                        <div>
                          <label className="mb-1 block text-[11px] text-slate-400">
                            Статус / Сведения (About) в WhatsApp
                          </label>
                          <input
                            value={profBio}
                            onChange={(e) => setProfBio(e.target.value)}
                            placeholder="На связи Пн–Пт 9:00–19:00"
                            className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                          />
                        </div>
                        <p className="text-[11px] text-slate-500">
                          Примечание: протокол WhatsApp Linked Devices позволяет менять статус (About); имя и
                          аватарка редактируются на основном телефоне.
                        </p>
                      </>
                    )}

                    {feedback && (
                      <div
                        className={`rounded-lg px-3 py-2 text-xs ${
                          feedback.ok
                            ? 'bg-emerald-500/15 text-emerald-300'
                            : 'bg-rose-500/15 text-rose-300'
                        }`}
                      >
                        {feedback.text}
                      </div>
                    )}

                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditingProfileId(null)}
                        className="rounded-lg bg-slate-800 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700"
                      >
                        Закрыть
                      </button>
                      <button
                        type="button"
                        disabled={savingProfile}
                        onClick={() => handleSaveProfile(acc)}
                        className="rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                      >
                        {savingProfile ? 'Обновление...' : 'Обновить профиль'}
                      </button>
                    </div>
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

                {/* Telegram / MAX 2FA Password input */}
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

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div className="flex items-center gap-1.5">
                    <button
                      onClick={() => openSettings(acc)}
                      className="flex items-center gap-1.5 rounded-xl bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
                    >
                      <Settings className="h-3.5 w-3.5" /> Настройки
                    </button>
                    {acc.status === 'CONNECTED' && (
                      <button
                        onClick={() => openProfile(acc)}
                        className="flex items-center gap-1.5 rounded-xl bg-indigo-600/20 px-3 py-2 text-xs font-medium text-indigo-200 ring-1 ring-indigo-500/30 hover:bg-indigo-600/30"
                      >
                        <UserCog className="h-3.5 w-3.5" /> Профиль
                      </button>
                    )}
                  </div>

                  <div className="flex items-center gap-2">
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
              </div>
            );
          })}
        </div>
      </div>
    </AppShell>
  );
}
