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

const execFileAsync = promisify(execFile);

const createAccountSchema = z.object({
  channel: z.nativeEnum(ChannelType),
  label: z.string().min(1),
  phone: z.string().optional(),
  proxyUrl: z.string().optional(),
  dailyLimit: z.number().int().min(1).max(10000).optional(),
});

const updateAccountSchema = z.object({
  label: z.string().min(1).optional(),
  phone: z.string().nullable().optional(),
  proxyUrl: z.string().nullable().optional(),
  dailyLimit: z.number().int().min(1).max(10000).optional(),
  reconnect: z.boolean().optional(),
});

const updateProfileSchema = z.object({
  firstName: z.string().max(128).optional(),
  lastName: z.string().max(128).optional(),
  bio: z.string().max(500).optional(),
  avatarBase64: z.string().max(4_000_000).optional(),
});

export async function accountRoutes(app: FastifyInstance) {
  app.get('/api/accounts', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    return prisma.channelAccount.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
  });

  app.post('/api/accounts/test-proxy', { preHandler: requireAuth }, async (request, reply) => {
    const { proxyUrl } = (request.body as { proxyUrl?: string }) || {};
    const raw = (proxyUrl || '').trim();
    if (!raw) {
      return reply.status(400).send({ ok: false, error: 'Укажите URL прокси (например socks5://ip:port)' });
    }
    let parsed: URL;
    try {
      parsed = new URL(raw);
      if (!['socks5:', 'socks5h:', 'socks4:', 'http:', 'https:'].includes(parsed.protocol)) {
        throw new Error('Unsupported protocol');
      }
    } catch {
      return reply.status(400).send({
        ok: false,
        error: 'Неверный формат. Используйте socks5://ip:port или socks5://user:pass@ip:port',
      });
    }

    // Use socks5h so DNS is resolved through the proxy
    const curlProxy = raw.startsWith('socks5://') ? `socks5h://${raw.slice(9)}` : raw;
    const start = Date.now();
    try {
      const { stdout } = await execFileAsync(
        'curl',
        ['-sS', '-m', '12', '--proxy', curlProxy, 'https://ipinfo.io/json'],
        { timeout: 14000 }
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
      const msg = err instanceof Error ? err.message : 'Не удалось подключиться через прокси';
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: msg.slice(0, 220),
      };
    }
  });

  app.post('/api/accounts', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = createAccountSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const { channel, label, phone, proxyUrl, dailyLimit } = parsed.data;

    const account = await prisma.channelAccount.create({
      data: {
        workspaceId,
        channel,
        label: label.trim(),
        phone: phone ? normalizePhone(phone) || phone.trim() : null,
        proxyUrl: proxyUrl?.trim() || null,
        dailyLimit: dailyLimit ?? 200,
      },
    });

    return reply.status(201).send(account);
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

    const { label, phone, proxyUrl, dailyLimit, reconnect } = parsed.data;
    const nextProxy = proxyUrl === undefined ? existing.proxyUrl : proxyUrl?.trim() || null;
    const nextPhone =
      phone === undefined ? existing.phone : phone?.trim() ? normalizePhone(phone) || phone.trim() : null;

    const updated = await prisma.channelAccount.update({
      where: { id: existing.id },
      data: {
        ...(label !== undefined ? { label: label.trim() } : {}),
        phone: nextPhone,
        proxyUrl: nextProxy,
        ...(dailyLimit !== undefined ? { dailyLimit } : {}),
        ...(reconnect ? { status: AccountStatus.CONNECTING, lastError: null } : {}),
      },
    });

    emitToWorkspace(workspaceId, 'account:updated', updated);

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

    return updated;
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

  app.delete('/api/proxies/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const existing = await prisma.proxyServer.findFirst({ where: { id, workspaceId } });
    if (!existing) return reply.status(404).send({ error: 'Прокси не найден' });
    await prisma.proxyServer.delete({ where: { id: existing.id } });
    return { ok: true };
  });
}
