import { AccountStatus, ChannelType } from '@prisma/client';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import { normalizePhone } from '../lib/phone';
import { emitToWorkspace, sendWorkerCommand } from '../lib/worker-bridge';
import { checkWorkspaceProxies, normalizeProxyUrl, probeProxy } from '../lib/resilience';
import { getEffectiveWarmupLimit } from '../lib/campaign-queue';
import { provisionVpsProxy } from '../lib/vps-proxy-provisioner';

const execFileAsync = promisify(execFile);

const createAccountSchema = z.object({
  channel: z.nativeEnum(ChannelType),
  label: z.string().min(1),
  phone: z.string().optional(),
  proxyUrl: z.string().optional(),
  dailyLimit: z.number().int().min(1).max(10000).optional(),
  warmupEnabled: z.boolean().optional(),
});

const updateAccountSchema = z.object({
  label: z.string().min(1).optional(),
  phone: z.string().nullable().optional(),
  proxyUrl: z.string().nullable().optional(),
  dailyLimit: z.number().int().min(1).max(10000).optional(),
  warmupEnabled: z.boolean().optional(),
  resetSentToday: z.boolean().optional(),
  reconnect: z.boolean().optional(),
});

const updateProfileSchema = z.object({
  firstName: z.string().max(128).optional(),
  lastName: z.string().max(128).optional(),
  bio: z.string().max(500).optional(),
  avatarBase64: z.string().max(4_000_000).optional(),
});

function withEffectiveLimit<T extends { dailyLimit: number; createdAt: Date; warmupEnabled: boolean }>(acc: T) {
  return {
    ...acc,
    effectiveDailyLimit: getEffectiveWarmupLimit(acc),
  };
}

export async function accountRoutes(app: FastifyInstance) {
  app.get('/api/accounts', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const rows = await prisma.channelAccount.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
    return rows.map(withEffectiveLimit);
  });

  app.post('/api/accounts/test-proxy', { preHandler: requireAuth }, async (request, reply) => {
    const { proxyUrl } = (request.body as { proxyUrl?: string }) || {};
    const raw = (proxyUrl || '').trim();
    if (!raw) {
      return reply.status(400).send({
        ok: false,
        error: 'Укажите прокси (например socks5://user:pass@ip:port, socks5://ip:port@user:pass или ip:port:user:pass)',
      });
    }
    const result = await probeProxy(raw);
    if (!result.normalizedUrl) {
      return reply.status(400).send({
        ok: false,
        error: 'Не удалось распознать формат прокси. Поддерживаются socks5://user:pass@host:port, host:port@user:pass, host:port:user:pass',
      });
    }
    return result;
  });

  app.post('/api/accounts', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = createAccountSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const { channel, label, phone, proxyUrl, dailyLimit, warmupEnabled } = parsed.data;
    const rawProxy = proxyUrl?.trim() || '';
    const normalizedProxy = rawProxy ? normalizeProxyUrl(rawProxy) : null;
    if (rawProxy && !normalizedProxy) {
      return reply.status(400).send({ error: 'Не удалось распознать формат прокси' });
    }

    const account = await prisma.channelAccount.create({
      data: {
        workspaceId,
        channel,
        label: label.trim(),
        phone: phone ? normalizePhone(phone) || phone.trim() : null,
        proxyUrl: normalizedProxy,
        dailyLimit: dailyLimit ?? 200,
        warmupEnabled: warmupEnabled ?? true,
      },
    });

    return reply.status(201).send(withEffectiveLimit(account));
  });

  app.patch('/api/accounts/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const parsed = updateAccountSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }

    const existing = await prisma.channelAccount.findFirst({ where: { id, workspaceId } });
    if (!existing) return reply.status(404).send({ error: 'Аккаунт не найден' });

    const { label, phone, proxyUrl, dailyLimit, warmupEnabled, resetSentToday, reconnect } = parsed.data;
    let nextProxy = existing.proxyUrl;
    if (proxyUrl !== undefined) {
      const rawProxy = proxyUrl?.trim() || '';
      if (!rawProxy) {
        nextProxy = null;
      } else {
        const norm = normalizeProxyUrl(rawProxy);
        if (!norm) {
          return reply.status(400).send({ error: 'Не удалось распознать формат прокси' });
        }
        nextProxy = norm;
      }
    }
    const nextPhone =
      phone === undefined ? existing.phone : phone?.trim() ? normalizePhone(phone) || phone.trim() : null;

    const updated = await prisma.channelAccount.update({
      where: { id: existing.id },
      data: {
        ...(label !== undefined ? { label: label.trim() } : {}),
        phone: nextPhone,
        proxyUrl: nextProxy,
        ...(dailyLimit !== undefined ? { dailyLimit } : {}),
        ...(warmupEnabled !== undefined ? { warmupEnabled } : {}),
        ...(resetSentToday ? { sentToday: 0 } : {}),
        ...(reconnect ? { status: AccountStatus.CONNECTING, lastError: null } : {}),
      },
    });

    const enriched = withEffectiveLimit(updated);
    emitToWorkspace(workspaceId, 'account:updated', enriched);

    if (reconnect) {
      await sendWorkerCommand(existing.channel, {
        type: 'session.connect',
        accountId: existing.id,
        workspaceId,
        payload: {
          phone: updated.phone,
          proxyUrl: updated.proxyUrl,
        },
      });
    }

    return enriched;
  });

  app.get('/api/accounts/:id/profile', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };

    const account = await prisma.channelAccount.findFirst({ where: { id, workspaceId } });
    if (!account) return reply.status(404).send({ error: 'Аккаунт не найден' });
    if (account.status !== AccountStatus.CONNECTED) {
      return reply.status(400).send({ error: 'Аккаунт не подключён' });
    }

    await sendWorkerCommand(account.channel, {
      type: 'profile.get',
      accountId: account.id,
      workspaceId,
    });

    return { ok: true, queued: true };
  });

  app.post('/api/accounts/:id/profile', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const parsed = updateProfileSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }

    const account = await prisma.channelAccount.findFirst({ where: { id, workspaceId } });
    if (!account) return reply.status(404).send({ error: 'Аккаунт не найден' });
    if (account.status !== AccountStatus.CONNECTED) {
      return reply.status(400).send({ error: 'Аккаунт должен быть подключён (CONNECTED) для смены профиля' });
    }

    await sendWorkerCommand(account.channel, {
      type: 'profile.update',
      accountId: account.id,
      workspaceId,
      payload: parsed.data,
    });

    return { ok: true, queued: true };
  });

  app.post('/api/accounts/:id/connect', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const body = (request.body as { phone?: string } | undefined) || {};

    const account = await prisma.channelAccount.findFirst({
      where: { id, workspaceId },
    });
    if (!account) {
      return reply.status(404).send({ error: 'Аккаунт не найден' });
    }

    const phone = body.phone ? normalizePhone(body.phone) || body.phone : account.phone;

    const updated = await prisma.channelAccount.update({
      where: { id: account.id },
      data: {
        status: AccountStatus.CONNECTING,
        autoReconnect: true,
        lastError: null,
        lastQr: null,
        ...(phone ? { phone } : {}),
      },
    });

    emitToWorkspace(workspaceId, 'account:updated', updated);

    await sendWorkerCommand(account.channel, {
      type: 'session.connect',
      accountId: account.id,
      workspaceId,
      payload: {
        phone: updated.phone,
        proxyUrl: updated.proxyUrl,
      },
    });

    return updated;
  });

  app.post('/api/accounts/:id/verify-code', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const { code } = (request.body as { code?: string }) || {};

    if (!code) {
      return reply.status(400).send({ error: 'Введите код подтверждения' });
    }

    const account = await prisma.channelAccount.findFirst({ where: { id, workspaceId } });
    if (!account) return reply.status(404).send({ error: 'Аккаунт не найден' });

    await sendWorkerCommand(account.channel, {
      type: 'session.submit_code',
      accountId: account.id,
      workspaceId,
      payload: { code: code.trim() },
    });

    return { ok: true };
  });

  app.post('/api/accounts/:id/verify-password', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const { password } = (request.body as { password?: string }) || {};

    if (!password) {
      return reply.status(400).send({ error: 'Введите облачный пароль 2FA' });
    }

    const account = await prisma.channelAccount.findFirst({ where: { id, workspaceId } });
    if (!account) return reply.status(404).send({ error: 'Аккаунт не найден' });

    await sendWorkerCommand(account.channel, {
      type: 'session.submit_password',
      accountId: account.id,
      workspaceId,
      payload: { password },
    });

    return { ok: true };
  });

  app.post('/api/accounts/:id/disconnect', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };

    const account = await prisma.channelAccount.findFirst({ where: { id, workspaceId } });
    if (!account) return reply.status(404).send({ error: 'Аккаунт не найден' });

    await sendWorkerCommand(account.channel, {
      type: 'session.disconnect',
      accountId: account.id,
      workspaceId,
    });

    const updated = await prisma.channelAccount.update({
      where: { id: account.id },
      data: { status: AccountStatus.DISCONNECTED, autoReconnect: false, lastQr: null },
    });
    emitToWorkspace(workspaceId, 'account:updated', updated);
    return updated;
  });

  app.delete('/api/accounts/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };

    const account = await prisma.channelAccount.findFirst({ where: { id, workspaceId } });
    if (!account) return reply.status(404).send({ error: 'Аккаунт не найден' });

    await sendWorkerCommand(account.channel, {
      type: 'session.disconnect',
      accountId: account.id,
      workspaceId,
    });

    await prisma.channelAccount.delete({ where: { id: account.id } });
    return { ok: true };
  });

  // --- Backup Proxy Pool (for automatic failover) ---

  app.get('/api/proxies', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    return prisma.proxyServer.findMany({
      where: { workspaceId },
      orderBy: [{ isAlive: 'desc' }, { latencyMs: 'asc' }, { createdAt: 'desc' }],
    });
  });

  app.post('/api/proxies', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const body = (request.body as { urls?: string; url?: string; label?: string }) || {};
    const rawLines = (body.urls || body.url || '')
      .split(/[\r\n,;]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    if (rawLines.length === 0) {
      return reply.status(400).send({ error: 'Укажите хотя бы один URL прокси (например socks5://ip:port)' });
    }

    const added = [];
    for (const line of rawLines.slice(0, 30)) {
      const normalized = normalizeProxyUrl(line);
      if (!normalized) continue;
      const probe = await probeProxy(normalized);
      const saved = await prisma.proxyServer.upsert({
        where: { workspaceId_url: { workspaceId, url: normalized } },
        create: {
          workspaceId,
          url: normalized,
          label: body.label?.trim() || null,
          isAlive: probe.ok,
          latencyMs: probe.ok ? probe.latencyMs : null,
          country: probe.country || null,
          failCount: probe.ok ? 0 : 1,
          lastCheckedAt: new Date(),
          lastError: probe.ok ? null : probe.error || 'Не отвечает',
        },
        update: {
          isAlive: probe.ok,
          latencyMs: probe.ok ? probe.latencyMs : null,
          country: probe.country || undefined,
          failCount: probe.ok ? 0 : { increment: 1 },
          lastCheckedAt: new Date(),
          lastError: probe.ok ? null : probe.error || 'Не отвечает',
        },
      });
      added.push(saved);
    }

    if (added.length === 0) {
      return reply.status(400).send({ error: 'Неверный формат прокси. Используйте socks5://ip:port' });
    }
    return reply.status(201).send(added);
  });

  app.post('/api/proxies/check-all', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    return checkWorkspaceProxies(workspaceId);
  });

  app.post('/api/proxies/provision-vps', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const body =
      (request.body as {
        host?: string;
        sshPort?: number;
        username?: string;
        password?: string;
        allowedIp?: string;
        includeHttp?: boolean;
      }) || {};

    try {
      const result = await provisionVpsProxy({
        host: body.host || '',
        sshPort: body.sshPort,
        username: body.username || 'root',
        password: body.password || '',
        allowedIp: body.allowedIp,
        includeHttp: Boolean(body.includeHttp),
      });

      const urlsToAdd = [result.socks5Url, ...(result.httpUrl ? [result.httpUrl] : [])];
      const savedProxies = [];

      for (const rawUrl of urlsToAdd) {
        const normalized = normalizeProxyUrl(rawUrl);
        if (!normalized) continue;
        const probe = await probeProxy(normalized);
        const saved = await prisma.proxyServer.upsert({
          where: { workspaceId_url: { workspaceId, url: normalized } },
          create: {
            workspaceId,
            url: normalized,
            label: `VPS ${String(body.host || '').trim()}`,
            isAlive: probe.ok,
            latencyMs: probe.ok ? probe.latencyMs : null,
            country: probe.country || null,
            failCount: probe.ok ? 0 : 1,
            lastCheckedAt: new Date(),
            lastError: probe.ok ? null : probe.error || 'Не отвечает',
          },
          update: {
            isAlive: probe.ok,
            latencyMs: probe.ok ? probe.latencyMs : null,
            country: probe.country || undefined,
            failCount: probe.ok ? 0 : { increment: 1 },
            lastCheckedAt: new Date(),
            lastError: probe.ok ? null : probe.error || 'Не отвечает',
          },
        });
        savedProxies.push(saved);
      }

      return reply.status(201).send({
        ok: true,
        socks5Url: result.socks5Url,
        httpUrl: result.httpUrl,
        socks5Port: result.socks5Port,
        httpPort: result.httpPort,
        osInfo: result.osInfo,
        bbrEnabled: result.bbrEnabled,
        proxies: savedProxies,
      });
    } catch (err: any) {
      const status = typeof err?.status === 'number' ? err.status : 500;
      return reply.status(status).send({
        error: err?.message || 'Не удалось развернуть прокси на VPS',
      });
    }
  });

  app.delete('/api/proxies/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const existing = await prisma.proxyServer.findFirst({ where: { id, workspaceId } });
    if (!existing) return reply.status(404).send({ error: 'Прокси не найден' });
    await prisma.proxyServer.delete({ where: { id: existing.id } });
    return { ok: true };
  });
}
