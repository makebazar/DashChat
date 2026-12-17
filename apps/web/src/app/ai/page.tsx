'use client';

import { useEffect, useState } from 'react';
import {
  Sparkles,
  Save,
  CheckCircle2,
  XCircle,
  Loader2,
  Plus,
  Trash2,
  Send,
  RotateCcw,
  KeyRound,
  Bot,
} from 'lucide-react';
import { AppShell } from '@/components/AppShell';
import { apiFetch } from '@/lib/api';

interface ExamplePair {
  user: string;
  assistant: string;
}

interface AiSettings {
  provider: string;
  baseUrl: string;
  apiKey: string;
  hasApiKey?: boolean;
  model: string;
  temperature: number;
  maxTokens: number;
  assistantName: string;
  assistantRole: string;
  companyName: string;
  tone: 'friendly' | 'formal' | 'expert' | 'concise';
  replyLength: 'short' | 'medium' | 'detailed';
  useEmoji: boolean;
  systemPrompt: string;
  knowledgeBase: string;
  forbiddenTopics: string;
  examplePairs: ExamplePair[];
  autoReplyEnabled: boolean;
  autoReplyChannels: ('WHATSAPP' | 'TELEGRAM' | 'MAX')[];
  replyDelayMinSec: number;
  replyDelayMaxSec: number;
  historyLimit: number;
  pauseOnHumanReply: boolean;
  handoffKeywords: string[];
  handoffPhrase: string;
  escalationEnabled: boolean;
  escalationTopics: string;
  escalationClientPhrase: string;
  tgNotifyBotToken?: string | null;
  hasTgNotifyBotToken?: boolean;
  tgNotifyChatId?: string | null;
  memoryEnabled: boolean;
  memoryInstructions: string;
  autoTagsEnabled: boolean;
  autoTagsList: string[];
  debounceSec: number;
  splitLongReplies: boolean;
  visionEnabled: boolean;
  followUpEnabled: boolean;
  followUpDelayMinutes: number;
  followUpMaxCount: number;
  followUpPrompt: string;
  copilotEnabled: boolean;
  campaignRewritePrompt: string;
}

const PROVIDER_PRESETS: Record<string, { label: string; baseUrl: string; models: string[] }> = {
  POLZA_AI: {
    label: 'Polza.AI (рекомендуется)',
    baseUrl: 'https://polza.ai/api/v1',
    models: [
      'deepseek/deepseek-v4.1-flash-1214',
      'openai/gpt-4o-mini',
      'openai/gpt-4o',
      'anthropic/claude-3.5-sonnet',
      'deepseek/deepseek-chat',
    ],
  },
  OPENROUTER: {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'google/gemini-2.5-flash'],
  },
  OPENAI: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini', 'gpt-4o'],
  },
  DEEPSEEK: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
  },
  CUSTOM: {
    label: 'Свой OpenAI-совместимый API',
    baseUrl: '',
    models: [],
  },
};

export default function AiSettingsPage() {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState('');
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    reply?: string;
    model?: string;
    latencyMs?: number;
    error?: string;
  } | null>(null);

  const [keywordsText, setKeywordsText] = useState('');
  const [autoTagsText, setAutoTagsText] = useState('');
  const [tgTesting, setTgTesting] = useState(false);
  const [tgTestResult, setTgTestResult] = useState<{ ok: boolean; error?: string } | null>(null);

  // Sandbox state
  const [sandboxMsgs, setSandboxMsgs] = useState<Array<{ role: 'user' | 'assistant'; content: string }>>([]);
  const [sandboxInput, setSandboxInput] = useState('');
  const [sandboxLoading, setSandboxLoading] = useState(false);
  const [sandboxError, setSandboxError] = useState('');

  useEffect(() => {
    apiFetch<AiSettings>('/api/ai/settings').then((s) => {
      setSettings({
        ...s,
        examplePairs: Array.isArray(s.examplePairs) ? s.examplePairs : [],
      });
      setKeywordsText((s.handoffKeywords || []).join(', '));
      setAutoTagsText((s.autoTagsList || []).join(', '));
    });
  }, []);

  if (!settings) {
    return (
      <AppShell>
        <div className="flex h-full items-center justify-center text-sm text-slate-400">
          Загрузка настроек AI-ассистента...
        </div>
      </AppShell>
    );
  }

  const update = <K extends keyof AiSettings>(key: K, value: AiSettings[K]) => {
    setSettings((prev) => (prev ? { ...prev, [key]: value } : prev));
  };

  const handleProviderChange = (provider: string) => {
    const preset = PROVIDER_PRESETS[provider];
    setSettings((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        provider,
        baseUrl: preset?.baseUrl || prev.baseUrl,
        model: preset?.models[0] || prev.model,
      };
    });
  };

  const toggleChannel = (ch: 'WHATSAPP' | 'TELEGRAM' | 'MAX') => {
    const has = settings.autoReplyChannels.includes(ch);
    update(
      'autoReplyChannels',
      has
        ? settings.autoReplyChannels.filter((c) => c !== ch)
        : [...settings.autoReplyChannels, ch]
    );
  };

  const handleSave = async () => {
    setSaving(true);
    setSavedNotice('');
    try {
      const payload = {
        ...settings,
        handoffKeywords: keywordsText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        autoTagsList: autoTagsText
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
      };
      const updated = await apiFetch<AiSettings>('/api/ai/settings', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      setSettings({
        ...updated,
        examplePairs: Array.isArray(updated.examplePairs) ? updated.examplePairs : [],
      });
      setAutoTagsText((updated.autoTagsList || []).join(', '));
      setSavedNotice('Настройки AI сохранены!');
      setTimeout(() => setSavedNotice(''), 3000);
    } catch (err) {
      alert(err instanceof Error ? err.message : 'Ошибка сохранения');
    } finally {
      setSaving(false);
    }
  };

  const handleTestTgNotify = async () => {
    setTgTesting(true);
    setTgTestResult(null);
    try {
      const res = await apiFetch<{ ok: boolean; error?: string }>('/api/ai/test-tg-notify', {
        method: 'POST',
        body: JSON.stringify({
          tgNotifyBotToken: settings.tgNotifyBotToken || '',
          tgNotifyChatId: settings.tgNotifyChatId || '',
        }),
      });
      setTgTestResult(res);
    } catch (err) {
      setTgTestResult({ ok: false, error: err instanceof Error ? err.message : 'Ошибка теста' });
    } finally {
      setTgTesting(false);
    }
  };

  const handleTestConnection = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await apiFetch<{
        ok: boolean;
        reply?: string;
        model?: string;
        latencyMs?: number;
        error?: string;
      }>('/api/ai/test-connection', {
        method: 'POST',
        body: JSON.stringify({
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.model,
        }),
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({ ok: false, error: err instanceof Error ? err.message : 'Ошибка теста' });
    } finally {
      setTesting(false);
    }
  };

  const handleSandboxSend = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sandboxInput.trim() || sandboxLoading) return;
    const nextHistory = [...sandboxMsgs, { role: 'user' as const, content: sandboxInput.trim() }];
    setSandboxMsgs(nextHistory);
    setSandboxInput('');
    setSandboxLoading(true);
    setSandboxError('');
    try {
      const res = await apiFetch<{ reply: string }>('/api/ai/sandbox', {
        method: 'POST',
        body: JSON.stringify({ messages: nextHistory }),
      });
      setSandboxMsgs((prev) => [...prev, { role: 'assistant', content: res.reply }]);
    } catch (err) {
      setSandboxError(err instanceof Error ? err.message : 'Ошибка ответа AI');
    } finally {
      setSandboxLoading(false);
    }
  };

  const presetModels = PROVIDER_PRESETS[settings.provider]?.models || [];

  return (
    <AppShell>
      <div className="flex h-full overflow-hidden">
        {/* Left: Detailed AI Configuration */}
        <div className="flex-1 overflow-y-auto p-6 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="flex items-center gap-2 text-xl font-semibold text-white">
                <Sparkles className="h-5 w-5 text-indigo-400" />
                Настройка AI-ассистента (LLM)
              </h1>
              <p className="text-xs text-slate-400">
                Подключение Polza.AI, личность ассистента, база знаний, примеры ответов и 3 режима работы
              </p>
            </div>
            <div className="flex items-center gap-3">
              {savedNotice && <span className="text-xs text-emerald-400">{savedNotice}</span>}
              <button
                onClick={handleSave}
                disabled={saving}
                className="flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Save className="h-4 w-4" />}
                Сохранить всё
              </button>
            </div>
          </div>

          {/* 1. API Provider & Key (Polza.AI) */}
          <section className="rounded-2xl border border-slate-800/80 bg-[#0d1321] p-5 space-y-4">
            <div className="flex items-center gap-2 text-sm font-semibold text-white">
              <KeyRound className="h-4 w-4 text-indigo-400" />
              1. Подключение LLM API (Polza.AI и совместимые)
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Провайдер</label>
                <select
                  value={settings.provider}
                  onChange={(e) => handleProviderChange(e.target.value)}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                >
                  {Object.entries(PROVIDER_PRESETS).map(([key, p]) => (
                    <option key={key} value={key}>
                      {p.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Base URL</label>
                <input
                  value={settings.baseUrl}
                  onChange={(e) => update('baseUrl', e.target.value)}
                  placeholder="https://polza.ai/api/v1"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  API-ключ {settings.hasApiKey ? '(ключ сохранён — вставьте новый для замены)' : '(обязательно)'}
                </label>
                <input
                  type="password"
                  value={settings.apiKey}
                  onChange={(e) => update('apiKey', e.target.value)}
                  placeholder="sk-..."
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Модель (можно вписать любую из каталога)</label>
                <input
                  list="ai-models-list"
                  value={settings.model}
                  onChange={(e) => update('model', e.target.value)}
                  placeholder="openai/gpt-4o-mini"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
                <datalist id="ai-models-list">
                  {presetModels.map((m) => (
                    <option key={m} value={m} />
                  ))}
                </datalist>
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3 items-end">
              <div>
                <label className="mb-1 block text-xs text-slate-400">
                  Креативность (temperature): {settings.temperature}
                </label>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.1}
                  value={settings.temperature}
                  onChange={(e) => update('temperature', Number(e.target.value))}
                  className="w-full accent-indigo-500"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Макс. токенов в ответе (до 131 072)</label>
                <input
                  type="number"
                  min={50}
                  max={131072}
                  value={settings.maxTokens}
                  onChange={(e) => update('maxTokens', Number(e.target.value))}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <button
                  type="button"
                  onClick={handleTestConnection}
                  disabled={testing}
                  className="flex w-full items-center justify-center gap-2 rounded-xl border border-indigo-500/40 bg-indigo-600/20 px-4 py-2 text-sm font-medium text-indigo-200 hover:bg-indigo-600/30 disabled:opacity-50"
                >
                  {testing ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Проверить API-ключ'}
                </button>
              </div>
            </div>

            {testResult && (
              <div
                className={`flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-xs ${
                  testResult.ok
                    ? 'border border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                    : 'border border-rose-500/30 bg-rose-500/10 text-rose-300'
                }`}
              >
                {testResult.ok ? (
                  <>
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>
                      Подключено! Ответ: «{testResult.reply}» · Модель: {testResult.model} · {testResult.latencyMs} мс
                    </span>
                  </>
                ) : (
                  <>
                    <XCircle className="h-4 w-4 shrink-0" />
                    <span>{testResult.error}</span>
                  </>
                )}
              </div>
            )}
          </section>

          {/* 2. Persona & Style */}
          <section className="rounded-2xl border border-slate-800/80 bg-[#0d1321] p-5 space-y-4">
            <div className="text-sm font-semibold text-white">2. Личность и стиль общения ассистента</div>
            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Имя ассистента</label>
                <input
                  value={settings.assistantName}
                  onChange={(e) => update('assistantName', e.target.value)}
                  placeholder="Анна"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Роль / Должность</label>
                <input
                  value={settings.assistantRole}
                  onChange={(e) => update('assistantRole', e.target.value)}
                  placeholder="Менеджер по продажам"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Название компании</label>
                <input
                  value={settings.companyName}
                  onChange={(e) => update('companyName', e.target.value)}
                  placeholder="ООО Ромашка"
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                />
              </div>
            </div>

            <div className="grid gap-4 md:grid-cols-3 items-center">
              <div>
                <label className="mb-1 block text-xs text-slate-400">Тон общения</label>
                <select
                  value={settings.tone}
                  onChange={(e) => update('tone', e.target.value as AiSettings['tone'])}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                >
                  <option value="friendly">Дружелюбный и тёплый</option>
                  <option value="formal">Деловой (на «Вы»)</option>
                  <option value="expert">Экспертный</option>
                  <option value="concise">Максимально лаконичный</option>
                </select>
              </div>
              <div>
                <label className="mb-1 block text-xs text-slate-400">Длина ответов</label>
                <select
                  value={settings.replyLength}
                  onChange={(e) => update('replyLength', e.target.value as AiSettings['replyLength'])}
                  className="w-full rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-sm text-white"
                >
                  <option value="short">Короткие (1–2 предложения)</option>
                  <option value="medium">Средние (2–4 предложения)</option>
                  <option value="detailed">Подробные</option>
                </select>
              </div>
              <label className="mt-5 flex cursor-pointer items-center gap-2.5 text-sm text-slate-200">
                <input
                  type="checkbox"
                  checked={settings.useEmoji}
                  onChange={(e) => update('useEmoji', e.target.checked)}
                  className="rounded border-slate-600 bg-slate-950"
                />
                Использовать эмодзи в ответах
              </label>
            </div>
          </section>

          {/* 3. Prompt, Knowledge Base, Restrictions & Few-Shot Examples */}
          <section className="rounded-2xl border border-slate-800/80 bg-[#0d1321] p-5 space-y-4">
            <div className="text-sm font-semibold text-white">
              3. Инструкции, База знаний и Примеры идеальных ответов
            </div>

            <div>
              <label className="mb-1 block text-xs text-slate-400">
                Системный промпт (как ассистент должен себя вести и к чему вести диалог)
              </label>
              <textarea
                rows={4}
                value={settings.systemPrompt}
                onChange={(e) => update('systemPrompt', e.target.value)}
                className="w-full rounded-xl border border-slate-700 bg-slate-900 p-3 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs text-slate-400">
                База знаний (прайс-лист, услуги, адреса, часы работы, ответы на частые вопросы)
              </label>
              <textarea
                rows={6}
                value={settings.knowledgeBase}
                onChange={(e) => update('knowledgeBase', e.target.value)}
                placeholder="Например:&#10;- Доставка по Москве 500 руб, от 5000 руб бесплатно&#10;- Режим работы: Пн-Сб 9:00–20:00&#10;- Сайт: ..."
                className="w-full rounded-xl border border-slate-700 bg-slate-900 p-3 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>

            <div>
              <label className="mb-1 block text-xs text-slate-400">
                Запрещённые темы и ограничения (чего ассистент никогда не должен делать/обещать)
              </label>
              <textarea
                rows={2}
                value={settings.forbiddenTopics}
                onChange={(e) => update('forbiddenTopics', e.target.value)}
                placeholder="Например: Не давай скидки больше 10%. Не обсуждай конкурентов."
                className="w-full rounded-xl border border-slate-700 bg-slate-900 p-3 text-sm text-white outline-none focus:border-indigo-500"
              />
            </div>

            {/* Few-Shot Examples */}
            <div className="space-y-2.5 pt-2">
              <div className="flex items-center justify-between">
                <label className="text-xs font-medium text-slate-300">
                  Примеры диалогов (Вопрос клиента → Идеальный ответ {settings.assistantName || 'ассистента'})
                </label>
                <button
                  type="button"
                  onClick={() =>
                    update('examplePairs', [...settings.examplePairs, { user: '', assistant: '' }])
                  }
                  className="flex items-center gap-1 rounded-lg bg-slate-800 px-2.5 py-1 text-xs text-indigo-300 hover:bg-slate-700"
                >
                  <Plus className="h-3.5 w-3.5" /> Добавить пример
                </button>
              </div>
              {settings.examplePairs.length === 0 && (
                <div className="rounded-xl border border-dashed border-slate-800 p-4 text-center text-xs text-slate-500">
                  Добавьте 2–3 примера, чтобы ассистент точно копировал ваш стиль продаж.
                </div>
              )}
              {settings.examplePairs.map((pair, idx) => (
                <div
                  key={idx}
                  className="grid gap-2 rounded-xl border border-slate-800 bg-slate-900/70 p-3 md:grid-cols-[1fr_1fr_auto]"
                >
                  <input
                    value={pair.user}
                    onChange={(e) => {
                      const next = [...settings.examplePairs];
                      next[idx] = { ...next[idx], user: e.target.value };
                      update('examplePairs', next);
                    }}
                    placeholder="Клиент: Сколько стоит?"
                    className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  />
                  <input
                    value={pair.assistant}
                    onChange={(e) => {
                      const next = [...settings.examplePairs];
                      next[idx] = { ...next[idx], assistant: e.target.value };
                      update('examplePairs', next);
                    }}
                    placeholder="Ответ: Базовый пакет — 4 900 ₽. Рассказать подробнее?"
                    className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      update(
                        'examplePairs',
                        settings.examplePairs.filter((_, i) => i !== idx)
                      )
                    }
                    className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-800 hover:text-rose-400"
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>
              ))}
            </div>
          </section>

          {/* 4. Three Modes Settings */}
          <section className="rounded-2xl border border-slate-800/80 bg-[#0d1321] p-5 space-y-5">
            <div className="text-sm font-semibold text-white">4. Режимы работы AI</div>

            {/* Mode 1: Auto-reply */}
            <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-white">Режим 1: AI-автоответчик 24/7</div>
                  <div className="text-xs text-slate-400">
                    Автоматически отвечает на входящие сообщения клиентов по выбранным каналам
                  </div>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs font-semibold">
                  <input
                    type="checkbox"
                    checked={settings.autoReplyEnabled}
                    onChange={(e) => update('autoReplyEnabled', e.target.checked)}
                    className="h-4 w-4 accent-indigo-500"
                  />
                  <span className={settings.autoReplyEnabled ? 'text-emerald-400' : 'text-slate-400'}>
                    {settings.autoReplyEnabled ? 'ВКЛЮЧЁН' : 'ВЫКЛЮЧЕН'}
                  </span>
                </label>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-400">Каналы автоответа:</span>
                {(['WHATSAPP', 'TELEGRAM', 'MAX'] as const).map((ch) => {
                  const active = settings.autoReplyChannels.includes(ch);
                  return (
                    <button
                      key={ch}
                      type="button"
                      onClick={() => toggleChannel(ch)}
                      className={`rounded-lg px-3 py-1 font-medium transition ${
                        active
                          ? 'bg-indigo-600 text-white'
                          : 'bg-slate-800 text-slate-400 hover:text-white'
                      }`}
                    >
                      {ch}
                    </button>
                  );
                })}
              </div>

              <div className="grid gap-4 md:grid-cols-4">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Склейка сообщений (сек)</label>
                  <input
                    type="number"
                    min={0}
                    max={30}
                    value={settings.debounceSec}
                    onChange={(e) => update('debounceSec', Number(e.target.value))}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
                  />
                  <div className="mt-0.5 text-[10px] text-slate-500">Ждать, пока клиент допишет</div>
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Мин. задержка (сек)</label>
                  <input
                    type="number"
                    min={1}
                    max={120}
                    value={settings.replyDelayMinSec}
                    onChange={(e) => update('replyDelayMinSec', Number(e.target.value))}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Макс. задержка (сек)</label>
                  <input
                    type="number"
                    min={1}
                    max={300}
                    value={settings.replyDelayMaxSec}
                    onChange={(e) => update('replyDelayMaxSec', Number(e.target.value))}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Контекст (до 200 сообщ.)</label>
                  <input
                    type="number"
                    min={2}
                    max={200}
                    value={settings.historyLimit}
                    onChange={(e) => update('historyLimit', Number(e.target.value))}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={settings.splitLongReplies}
                    onChange={(e) => update('splitLongReplies', e.target.checked)}
                    className="rounded border-slate-600 bg-slate-950"
                  />
                  Разбивать длинные ответы на 2–3 живых сообщения (с индикатором «печатает…» между ними)
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={settings.visionEnabled}
                    onChange={(e) => update('visionEnabled', e.target.checked)}
                    className="rounded border-slate-600 bg-slate-950"
                  />
                  Распознавать входящие фото от клиентов (Vision — модель видит картинки в чате)
                </label>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
                  <input
                    type="checkbox"
                    checked={settings.pauseOnHumanReply}
                    onChange={(e) => update('pauseOnHumanReply', e.target.checked)}
                    className="rounded border-slate-600 bg-slate-950"
                  />
                  Автоматически ставить AI на паузу в чате, как только ответил живой менеджер (перехват оператором)
                </label>
              </div>

              <div className="grid gap-4 md:grid-cols-2">
                <div>
                  <label className="mb-1 block text-xs text-slate-400">
                    Стоп-слова для перевода на оператора (через запятую)
                  </label>
                  <input
                    value={keywordsText}
                    onChange={(e) => setKeywordsText(e.target.value)}
                    placeholder="оператор, менеджер, человек, жалоба"
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-slate-400">Фраза при переводе на оператора</label>
                  <input
                    value={settings.handoffPhrase}
                    onChange={(e) => update('handoffPhrase', e.target.value)}
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  />
                </div>
              </div>
            </div>

            {/* Human-in-the-Loop Escalations + Telegram Manager Bot */}
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/5 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-amber-200">
                    Уточнения у менеджера («Уточню и вернусь») + Telegram-бот
                  </div>
                  <div className="text-xs text-slate-400">
                    Если клиент спрашивает свободное время записи или то, чего нет в базе — AI присылает вопрос во
                    вкладку «Уточнения AI» и в ваш Telegram, а после ответа (Reply) сама возвращается к клиенту.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.escalationEnabled}
                  onChange={(e) => update('escalationEnabled', e.target.checked)}
                  className="h-4 w-4 accent-amber-500"
                />
              </div>

              {settings.escalationEnabled && (
                <div className="space-y-3">
                  <div className="grid gap-3 md:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">
                        По каким темам AI должна уточнять у менеджера
                      </label>
                      <input
                        value={settings.escalationTopics}
                        onChange={(e) => update('escalationTopics', e.target.value)}
                        placeholder="свободное время записи, индивидуальная скидка, наличие..."
                        className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">
                        Что AI пишет клиенту, пока ждёт ваш ответ
                      </label>
                      <input
                        value={settings.escalationClientPhrase}
                        onChange={(e) => update('escalationClientPhrase', e.target.value)}
                        placeholder="Секунду, уточню у мастера и сразу вернусь к вам!"
                        className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                      />
                    </div>
                  </div>

                  <div className="rounded-lg border border-amber-500/20 bg-slate-950/60 p-3 space-y-2">
                    <div className="text-xs font-medium text-amber-100">
                      Уведомления и ответы прямо в Telegram (опционально)
                    </div>
                    <div className="grid gap-2 md:grid-cols-[1fr_180px_auto]">
                      <input
                        type="password"
                        value={settings.tgNotifyBotToken || ''}
                        onChange={(e) => update('tgNotifyBotToken', e.target.value)}
                        placeholder="Токен бота от @BotFather (123456:ABC...)"
                        className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                      />
                      <input
                        value={settings.tgNotifyChatId || ''}
                        onChange={(e) => update('tgNotifyChatId', e.target.value)}
                        placeholder="Chat ID менеджера/группы"
                        className="rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-white"
                      />
                      <button
                        type="button"
                        onClick={handleTestTgNotify}
                        disabled={tgTesting}
                        className="rounded-lg bg-amber-600/80 px-3 py-1.5 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
                      >
                        {tgTesting ? 'Отправка...' : 'Тест в TG'}
                      </button>
                    </div>
                    {tgTestResult && (
                      <div className={`text-[11px] ${tgTestResult.ok ? 'text-emerald-400' : 'text-rose-400'}`}>
                        {tgTestResult.ok
                          ? '✅ Тестовое сообщение отправлено в Telegram!'
                          : `❌ ${tgTestResult.error}`}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Client Memory & Auto-Tags (Auto-CRM) */}
            <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/5 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-emerald-200">
                    Память о клиенте и Авто-теги (авто-CRM)
                  </div>
                  <div className="text-xs text-slate-400">
                    AI сама запоминает и обновляет факты без дублей, а также автоматически вешает теги стадии лида.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.memoryEnabled}
                  onChange={(e) => update('memoryEnabled', e.target.checked)}
                  className="h-4 w-4 accent-emerald-500"
                />
              </div>

              {settings.memoryEnabled && (
                <div>
                  <label className="mb-1 block text-xs text-slate-400">
                    Что именно AI должна запоминать о клиенте
                  </label>
                  <textarea
                    rows={2}
                    value={settings.memoryInstructions}
                    onChange={(e) => update('memoryInstructions', e.target.value)}
                    placeholder="Запоминай: имя клиента, марку и модель авто, интересующую услугу, желаемую дату/время записи, бюджет и договорённости."
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 p-2.5 text-xs text-white outline-none focus:border-emerald-500"
                  />
                </div>
              )}

              <div className="border-t border-emerald-500/20 pt-3 space-y-2">
                <label className="flex cursor-pointer items-center gap-2 text-xs font-medium text-emerald-200">
                  <input
                    type="checkbox"
                    checked={settings.autoTagsEnabled}
                    onChange={(e) => update('autoTagsEnabled', e.target.checked)}
                    className="rounded border-slate-600 bg-slate-950 accent-emerald-500"
                  />
                  Автоматически вешать теги на клиента по ходу диалога
                </label>
                {settings.autoTagsEnabled && (
                  <input
                    value={autoTagsText}
                    onChange={(e) => setAutoTagsText(e.target.value)}
                    placeholder="горячий, ждёт расчёт, записан, дорого, отказ, повторный"
                    className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                  />
                )}
              </div>
            </div>

            {/* Auto Follow-Up */}
            <div className="rounded-xl border border-sky-500/30 bg-sky-500/5 p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <div className="text-sm font-medium text-sky-200">
                    Автодожим «молчунов» (Follow-up)
                  </div>
                  <div className="text-xs text-slate-400">
                    Если клиент перестал отвечать после сообщения AI, ассистент сам мягко напомнит о себе с учётом
                    памяти и истории чата.
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={settings.followUpEnabled}
                  onChange={(e) => update('followUpEnabled', e.target.checked)}
                  className="h-4 w-4 accent-sky-500"
                />
              </div>

              {settings.followUpEnabled && (
                <div className="space-y-3">
                  <div className="grid gap-3 md:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">
                        Через сколько минут тишины напомнить (мин)
                      </label>
                      <input
                        type="number"
                        min={5}
                        max={10080}
                        value={settings.followUpDelayMinutes}
                        onChange={(e) => update('followUpDelayMinutes', Number(e.target.value))}
                        className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                      />
                      <div className="mt-0.5 text-[10px] text-slate-500">
                        Например: 180 = 3 часа, 1440 = 24 часа
                      </div>
                    </div>
                    <div>
                      <label className="mb-1 block text-xs text-slate-400">
                        Максимум напоминаний подряд (1–5)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={5}
                        value={settings.followUpMaxCount}
                        onChange={(e) => update('followUpMaxCount', Number(e.target.value))}
                        className="w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-1.5 text-xs text-white"
                      />
                    </div>
                  </div>
                  <div>
                    <label className="mb-1 block text-xs text-slate-400">
                      Инструкция для AI при автодожиме
                    </label>
                    <textarea
                      rows={2}
                      value={settings.followUpPrompt}
                      onChange={(e) => update('followUpPrompt', e.target.value)}
                      className="w-full rounded-xl border border-slate-700 bg-slate-950 p-2.5 text-xs text-white outline-none focus:border-sky-500"
                    />
                  </div>
                </div>
              )}
            </div>

            {/* Mode 2 & 3 */}
            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-sm font-medium text-white">Режим 2: Подсказчик в чатах</div>
                  <input
                    type="checkbox"
                    checked={settings.copilotEnabled}
                    onChange={(e) => update('copilotEnabled', e.target.checked)}
                    className="h-4 w-4 accent-indigo-500"
                  />
                </div>
                <p className="text-xs text-slate-400">
                  Кнопка «✨ AI» в окне переписки генерирует готовый черновик ответа по истории диалога и базе
                  знаний.
                </p>
              </div>

              <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 space-y-2">
                <div className="text-sm font-medium text-white">Режим 3: Уникализация рассылок</div>
                <textarea
                  rows={2}
                  value={settings.campaignRewritePrompt}
                  onChange={(e) => update('campaignRewritePrompt', e.target.value)}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 p-2 text-xs text-white"
                />
              </div>
            </div>
          </section>
        </div>

        {/* Right: Live AI Sandbox */}
        <aside className="flex w-96 shrink-0 flex-col border-l border-slate-800/80 bg-[#0b101d]">
          <div className="flex items-center justify-between border-b border-slate-800/80 p-4">
            <div className="flex items-center gap-2">
              <Bot className="h-4 w-4 text-indigo-400" />
              <div>
                <div className="text-sm font-semibold text-white">
                  Тест: {settings.assistantName || 'Ассистент'}
                </div>
                <div className="text-[11px] text-slate-400">
                  Сохраните настройки и проверьте ответы вживую
                </div>
              </div>
            </div>
            <button
              onClick={() => {
                setSandboxMsgs([]);
                setSandboxError('');
              }}
              title="Очистить тестовый чат"
              className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
            >
              <RotateCcw className="h-4 w-4" />
            </button>
          </div>

          <div className="flex-1 overflow-y-auto p-4 space-y-3">
            {sandboxMsgs.length === 0 && (
              <div className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 text-center text-xs text-slate-400">
                Напишите сообщение «как клиент», чтобы проверить, как {settings.assistantName || 'ассистент'} отвечает
                с учётом вашей базы знаний и примеров.
              </div>
            )}
            {sandboxMsgs.map((m, i) => (
              <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[85%] rounded-2xl px-3.5 py-2 text-xs whitespace-pre-wrap ${
                    m.role === 'user'
                      ? 'bg-indigo-600 text-white rounded-br-sm'
                      : 'bg-slate-800 text-slate-100 rounded-bl-sm'
                  }`}
                >
                  {m.content}
                </div>
              </div>
            ))}
            {sandboxLoading && (
              <div className="flex items-center gap-2 text-xs text-slate-400">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {settings.assistantName || 'Ассистент'} печатает...
              </div>
            )}
            {sandboxError && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-2.5 text-xs text-rose-300">
                {sandboxError}
              </div>
            )}
          </div>

          <form onSubmit={handleSandboxSend} className="flex gap-2 border-t border-slate-800/80 p-3">
            <input
              value={sandboxInput}
              onChange={(e) => setSandboxInput(e.target.value)}
              placeholder="Написать как клиент..."
              className="flex-1 rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white outline-none focus:border-indigo-500"
            />
            <button
              type="submit"
              disabled={sandboxLoading || !sandboxInput.trim()}
              className="flex h-9 w-9 items-center justify-center rounded-xl bg-indigo-600 text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <Send className="h-4 w-4" />
            </button>
          </form>
        </aside>
      </div>
    </AppShell>
  );
}
