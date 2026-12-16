import { AccountStatus, ChannelType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import { normalizePhone } from '../lib/phone';
import { emitToWorkspace, sendWorkerCommand } from '../lib/worker-bridge';

const createAccountSchema = z.object({
  channel: z.nativeEnum(ChannelType),
  label: z.string().min(1),
  phone: z.string().optional(),
  proxyUrl: z.string().optional(),
  dailyLimit: z.number().int().min(1).max(10000).optional(),
});

export async function accountRoutes(app: FastifyInstance) {
  app.get('/api/accounts', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    return prisma.channelAccount.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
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
      data: { status: AccountStatus.DISCONNECTED, lastQr: null },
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
}
