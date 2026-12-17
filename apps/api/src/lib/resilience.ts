import { AccountStatus, MessageDirection, MessageStatus } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { prisma } from './prisma';
import { emitToWorkspace, sendWorkerCommand } from './worker-bridge';

const execFileAsync = promisify(execFile);

export interface ProxyProbeResult {
  ok: boolean;
  ip?: string;
  country?: string;
  city?: string;
  org?: string;
  latencyMs: number;
  error?: string;
}

export function normalizeProxyUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes('://') ? trimmed : `socks5://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (!['socks5:', 'socks5h:', 'socks4:', 'http:', 'https:'].includes(parsed.protocol)) {
      return null;
    }
    return candidate;
  } catch {
    return null;
  }
}

export async function probeProxy(rawUrl: string): Promise<ProxyProbeResult> {
  const normalized = normalizeProxyUrl(rawUrl);
  if (!normalized) {
    return { ok: false, latencyMs: 0, error: 'Неверный формат URL прокси' };
  }
  const curlProxy = normalized.startsWith('socks5://')
    ? `socks5h://${normalized.slice(9)}`
    : normalized;

  const start = Date.now();
  try {
    const { stdout } = await execFileAsync(
      'curl',
      ['-sS', '-m', '10', '--proxy', curlProxy, 'https://ipinfo.io/json'],
      { timeout: 12000 }
    );
    const latencyMs = Date.now() - start;
    const info = JSON.parse(stdout) as { ip?: string; country?: string; city?: string; org?: string };
    return {
      ok: true,
      ip: info.ip || '',
      country: info.country || '',
      city: info.city || '',
      org: info.org || '',
      latencyMs,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - start,
      error: (err instanceof Error ? err.message : 'Прокси не отвечает').slice(0, 220),
    };
  }
}

export function isTransientDisconnectError(error?: string | null): boolean {
  if (!error) return false;
  const lower = error.toLowerCase();
  const patterns = [
    'not connected',
    'disconnected',
    'timeout',
    'websocket',
    'broken pipe',
    'eof',
    'proxy',
    'connection',
    'reset by peer',
    'client is not',
    'session not found',
    'не подключ',
    'обрыв',
  ];
  return patterns.some((p) => lower.includes(p));
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function maskProxy(url?: string | null): string {
  if (!url) return 'без прокси';
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}${u.port ? `:${u.port}` : ''}`;
  } catch {
    return url;
  }
}

const lastAlertSentAt = new Map<string, number>();

export async function sendTelegramSystemAlert(
  workspaceId: string,
  alertKey: string,
  htmlText: string,
  throttleMs = 30 * 60_000
) {
  const now = Date.now();
  const prev = lastAlertSentAt.get(`${workspaceId}:${alertKey}`) || 0;
  if (throttleMs > 0 && now - prev < throttleMs) {
    return;
  }

  const settings = await prisma.aiSettings.findUnique({
    where: { workspaceId },
    select: { tgNotifyBotToken: true, tgNotifyChatId: true },
  });
  const token = settings?.tgNotifyBotToken?.trim();
  const chatId = settings?.tgNotifyChatId?.trim();
  if (!token || !chatId) return;

  lastAlertSentAt.set(`${workspaceId}:${alertKey}`, now);

  try {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 10000);
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        parse_mode: 'HTML',
        text: htmlText,
      }),
      signal: controller.signal,
    });
    clearTimeout(t);
  } catch (err) {
    console.error('[resilience] Telegram alert failed:', err);
  }
}

/**
 * Re-dispatches any PENDING (or transient-failed) outgoing messages from the last 30 minutes
 * immediately after an account recovers to CONNECTED.
 */
const flushingAccounts = new Set<string>();

export async function flushPendingOutboxForAccount(accountId: string) {
  if (flushingAccounts.has(accountId)) return;
  flushingAccounts.add(accountId);
  try {
    const account = await prisma.channelAccount.findUnique({ where: { id: accountId } });
    if (!account || account.status !== AccountStatus.CONNECTED) return;

    const cutoff = new Date(Date.now() - 30 * 60_000);
    const messages = await prisma.message.findMany({
      where: {
        accountId,
        direction: MessageDirection.OUTGOING,
        createdAt: { gte: cutoff },
        status: { in: [MessageStatus.PENDING, MessageStatus.FAILED] },
      },
      include: {
        conversation: { include: { contact: true } },
      },
      orderBy: { createdAt: 'asc' },
      take: 30,
    });

    const toRetry = messages.filter(
      (m) =>
        m.status === MessageStatus.PENDING ||
        (m.status === MessageStatus.FAILED && isTransientDisconnectError(m.error))
    );

    if (toRetry.length === 0) return;
    console.log(`[resilience] Flushing ${toRetry.length} pending outbox message(s) for account ${account.label}`);

    for (const msg of toRetry) {
      const updated = await prisma.message.update({
        where: { id: msg.id },
        data: { status: MessageStatus.PENDING, error: null },
      });
      emitToWorkspace(account.workspaceId, 'message:updated', updated);

      await sendWorkerCommand(account.channel, {
        type: 'message.send',
        accountId: account.id,
        workspaceId: account.workspaceId,
        payload: {
          messageId: msg.id,
          phone: msg.conversation.contact.phone,
          waJid: msg.conversation.contact.waJid,
          tgUserId: msg.conversation.contact.tgUserId,
          maxUserId: msg.conversation.contact.maxUserId,
          body: msg.body,
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  } catch (err) {
    console.error(`[resilience] Outbox flush error for ${accountId}:`, err);
  } finally {
    flushingAccounts.delete(accountId);
  }
}

export async function checkWorkspaceProxies(workspaceId?: string) {
  const proxies = await prisma.proxyServer.findMany({
    where: workspaceId ? { workspaceId } : undefined,
    orderBy: { createdAt: 'asc' },
  });

  const results = [];
  for (const proxy of proxies) {
    const res = await probeProxy(proxy.url);
    const updated = await prisma.proxyServer.update({
      where: { id: proxy.id },
      data: {
        isAlive: res.ok,
        latencyMs: res.ok ? res.latencyMs : null,
        country: res.ok ? res.country || proxy.country : proxy.country,
        failCount: res.ok ? 0 : { increment: 1 },
        lastCheckedAt: new Date(),
        lastError: res.ok ? null : res.error || 'Не отвечает',
      },
    });
    results.push(updated);
  }
  return results;
}

async function findLiveBackupProxy(workspaceId: string, excludeUrl?: string | null) {
  const candidates = await prisma.proxyServer.findMany({
    where: {
      workspaceId,
      ...(excludeUrl ? { url: { not: excludeUrl } } : {}),
    },
    orderBy: [{ isAlive: 'desc' }, { failCount: 'asc' }, { latencyMs: 'asc' }],
  });

  for (const cand of candidates) {
    const probe = await probeProxy(cand.url);
    await prisma.proxyServer.update({
      where: { id: cand.id },
      data: {
        isAlive: probe.ok,
        latencyMs: probe.ok ? probe.latencyMs : null,
        country: probe.ok ? probe.country || cand.country : cand.country,
        failCount: probe.ok ? 0 : { increment: 1 },
        lastCheckedAt: new Date(),
        lastError: probe.ok ? null : probe.error || 'Не отвечает',
      },
    });
    if (probe.ok) {
      return cand;
    }
  }
  return null;
}

const reconnectAttempts = new Map<string, { count: number; nextRetryAt: number }>();

export function resetAccountReconnectBackoff(accountId: string) {
  reconnectAttempts.delete(accountId);
}

async function attemptAccountRecovery(accountId: string) {
  const account = await prisma.channelAccount.findUnique({ where: { id: accountId } });
  if (!account || !account.autoReconnect) return;

  const now = Date.now();
  const state = reconnectAttempts.get(account.id);
  if (state && now < state.nextRetryAt) {
    return;
  }

  let nextProxyUrl = account.proxyUrl;
  let switchedFrom: string | null = null;

  if (account.proxyUrl) {
    const currentProbe = await probeProxy(account.proxyUrl);
    if (!currentProbe.ok) {
      // Mark dead in pool if present
      await prisma.proxyServer.updateMany({
        where: { workspaceId: account.workspaceId, url: account.proxyUrl },
        data: {
          isAlive: false,
          failCount: { increment: 1 },
          lastCheckedAt: new Date(),
          lastError: currentProbe.error || 'Не отвечает',
        },
      });

      const backup = await findLiveBackupProxy(account.workspaceId, account.proxyUrl);
      if (backup) {
        switchedFrom = account.proxyUrl;
        nextProxyUrl = backup.url;
      } else {
        // No working backup proxy right now — backoff and alert owner
        const nextCount = (state?.count || 0) + 1;
        const backoffMs = Math.min(5 * 60_000, nextCount * 60_000);
        reconnectAttempts.set(account.id, { count: nextCount, nextRetryAt: now + backoffMs });

        await sendTelegramSystemAlert(
          account.workspaceId,
          `proxy-dead-${account.id}`,
          `🚨 <b>Аккаунт офлайн: ${escapeHtml(account.label)}</b> [${account.channel}]\n` +
            `Прокси <code>${escapeHtml(maskProxy(account.proxyUrl))}</code> не отвечает, а живых резервных прокси в пуле нет.\n` +
            `Добавьте рабочий прокси в разделе <b>Аккаунты → Пул прокси</b>.`
        );
        return;
      }
    }
  }

  const nextCount = (state?.count || 0) + 1;
  const backoffMs = Math.min(3 * 60_000, nextCount * 30_000);
  reconnectAttempts.set(account.id, { count: nextCount, nextRetryAt: now + backoffMs });

  const updated = await prisma.channelAccount.update({
    where: { id: account.id },
    data: {
      proxyUrl: nextProxyUrl,
      status: AccountStatus.CONNECTING,
      lastError: switchedFrom
        ? `Переключение на резервный прокси ${maskProxy(nextProxyUrl)}...`
        : 'Авто-переподключение...',
    },
  });
  emitToWorkspace(account.workspaceId, 'account:updated', updated);

  await sendWorkerCommand(account.channel, {
    type: 'session.connect',
    accountId: account.id,
    workspaceId: account.workspaceId,
    payload: {
      phone: updated.phone,
      proxyUrl: updated.proxyUrl,
    },
  });

  if (switchedFrom) {
    await sendTelegramSystemAlert(
      account.workspaceId,
      `proxy-failover-${account.id}`,
      `🔄 <b>Авто-переключение прокси на «${escapeHtml(account.label)}»</b> [${account.channel}]\n` +
        `Старый прокси <code>${escapeHtml(maskProxy(switchedFrom))}</code> упал.\n` +
        `Переключил на резервный <code>${escapeHtml(maskProxy(nextProxyUrl))}</code> и переподключаю сессию...`,
      60_000
    );
  }
}

export function startResilienceWatchdog() {
  let tickCount = 0;
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    tickCount++;
    try {
      // Every 2 minutes: health-check all proxies in pool
      if (tickCount % 2 === 1) {
        await checkWorkspaceProxies().catch((err) =>
          console.error('[resilience] Proxy pool check error:', err)
        );
      }

      const twoMinAgo = new Date(Date.now() - 2 * 60_000);
      const accounts = await prisma.channelAccount.findMany({
        where: { autoReconnect: true },
      });

      for (const acc of accounts) {
        // 1. Recover accounts in ERROR, DISCONNECTED, or stuck in CONNECTING > 2m
        if (
          acc.status === AccountStatus.ERROR ||
          acc.status === AccountStatus.DISCONNECTED ||
          (acc.status === AccountStatus.CONNECTING && acc.updatedAt < twoMinAgo)
        ) {
          await attemptAccountRecovery(acc.id).catch((err) =>
            console.error(`[resilience] Recovery error for ${acc.id}:`, err)
          );
          continue;
        }

        // 2. Proactively switch CONNECTED account if its pool proxy failed >= 2 consecutive checks
        if (acc.status === AccountStatus.CONNECTED && acc.proxyUrl && tickCount % 2 === 1) {
          const poolEntry = await prisma.proxyServer.findFirst({
            where: { workspaceId: acc.workspaceId, url: acc.proxyUrl },
          });
          if (poolEntry && !poolEntry.isAlive && poolEntry.failCount >= 2) {
            await attemptAccountRecovery(acc.id).catch((err) =>
              console.error(`[resilience] Proactive failover error for ${acc.id}:`, err)
            );
          }
        }
      }
    } finally {
      running = false;
    }
  };

  // Run first check 30s after startup, then every 60s
  setTimeout(() => {
    tick().catch(() => {});
  }, 30_000);
  setInterval(() => {
    tick().catch(() => {});
  }, 60_000);

  console.log('[resilience] Proxy pool & session watchdog started');
}
