import { AccountStatus, ChannelType, ConversationStatus, MessageDirection, MessageStatus } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import { normalizePhone } from '../lib/phone';
import { saveBase64Media } from '../lib/uploads';
import { checkSinglePhoneOnChannel, emitToWorkspace, sendWorkerCommand } from '../lib/worker-bridge';
import { cancelPendingAiReply } from '../lib/ai';
import { redis } from '../lib/redis';

const sendMessageSchema = z.object({
  body: z.string().max(4000).optional().default(''),
  mediaBase64: z.string().max(12_000_000).optional(),
  mediaName: z.string().max(255).optional(),
  mediaMime: z.string().max(128).optional(),
});

const startConversationSchema = z.object({
  accountId: z.string().min(1).optional(),
  channel: z.nativeEnum(ChannelType).optional(),
  phone: z.string().min(3),
  name: z.string().optional(),
  body: z.string().max(4000).optional(),
});

export async function conversationRoutes(app: FastifyInstance) {
  app.get('/api/conversations/unread-count', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const agg = await prisma.conversation.aggregate({
      where: { workspaceId },
      _sum: { unreadCount: true },
    });
    return { unreadCount: agg._sum.unreadCount || 0 };
  });

  app.get('/api/conversations', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const query = request.query as {
      channel?: string;
      status?: string;
      unreadOnly?: string;
      search?: string;
    };

    const where: Record<string, unknown> = { workspaceId };
    if (query.channel && Object.values(ChannelType).includes(query.channel as ChannelType)) {
      where.channel = query.channel;
    }
    if (query.status && Object.values(ConversationStatus).includes(query.status as ConversationStatus)) {
      where.status = query.status;
    }
    if (query.unreadOnly === 'true') {
      where.unreadCount = { gt: 0 };
    }
    if (query.search?.trim()) {
      const q = query.search.trim();
      where.contact = {
        OR: [
          { phone: { contains: q, mode: 'insensitive' } },
          { name: { contains: q, mode: 'insensitive' } },
          { tgUsername: { contains: q, mode: 'insensitive' } },
        ],
      };
    }

    const list = await prisma.conversation.findMany({
      where,
      include: {
        contact: true,
        account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
        assignedTo: { select: { id: true, name: true, email: true } },
      },
      orderBy: { lastMessageAt: 'desc' },
      take: 250,
    });

    if (list.length === 0) return list;

    try {
      const keys = list.map((c) => `ai:typing:${c.id}`);
      const vals = await redis.mget(...keys);
      return list.map((c, idx) => ({
        ...c,
        aiTyping: Boolean(vals[idx]),
      }));
    } catch {
      return list.map((c) => ({ ...c, aiTyping: false }));
    }
  });

  app.post('/api/conversations/start', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = startConversationSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Выберите аккаунт или канал и введите корректный номер' });
    }
    const { accountId, channel, phone: rawPhone, name, body } = parsed.data;
    const phone = normalizePhone(rawPhone);
    if (!phone) {
      return reply.status(400).send({ error: 'Некорректный формат номера телефона (укажите 10–15 цифр)' });
    }

    let account = accountId
      ? await prisma.channelAccount.findFirst({ where: { id: accountId, workspaceId } })
      : null;

    if (!account && channel) {
      account = await prisma.channelAccount.findFirst({
        where: { workspaceId, channel, status: AccountStatus.CONNECTED },
        orderBy: { sentToday: 'asc' },
      });
      if (!account) {
        return reply.status(400).send({
          error: `Нет подключённого аккаунта ${channel}. Подключите его в «Маркетинг → Настройки».`,
        });
      }
    }

    if (!account) {
      return reply.status(404).send({ error: 'Рабочий аккаунт не найден' });
    }

    let contact = await prisma.contact.upsert({
      where: { workspaceId_phone: { workspaceId, phone } },
      create: { workspaceId, phone, name: name?.trim() || null },
      update: { ...(name?.trim() ? { name: name.trim() } : {}) },
    });

    // Pre-check that the guest actually exists on this channel BEFORE creating a dead conversation
    const existingConv = await prisma.conversation.findUnique({
      where: {
        workspaceId_contactId_channel_accountId: {
          workspaceId,
          contactId: contact.id,
          channel: account.channel,
          accountId: account.id,
        },
      },
      select: { id: true },
    });

    if (!existingConv) {
      const knownFlag =
        account.channel === ChannelType.WHATSAPP
          ? contact.hasWhatsApp
          : account.channel === ChannelType.TELEGRAM
            ? contact.hasTelegram
            : contact.hasMax;

      const notFoundMsg =
        account.channel === ChannelType.TELEGRAM
          ? 'Номер не найден в Telegram или скрыт настройками приватности — попробуйте WhatsApp или MAX'
          : account.channel === ChannelType.WHATSAPP
            ? 'Гость не зарегистрирован в WhatsApp по этому номеру — попробуйте Telegram или MAX'
            : 'Гость не зарегистрирован в MAX по этому номеру — попробуйте Telegram или WhatsApp';

      if (knownFlag !== true) {
        const checkRes = await checkSinglePhoneOnChannel({
          workspaceId,
          accountId: account.id,
          channel: account.channel,
          phone,
          timeoutMs: 6500,
        });
        if (checkRes && checkRes.exists === false) {
          return reply.status(400).send({ error: notFoundMsg });
        }
        if (checkRes && checkRes.exists === true && checkRes.externalId) {
          contact = await prisma.contact.update({
            where: { id: contact.id },
            data: {
              ...(account.channel === ChannelType.WHATSAPP
                ? { hasWhatsApp: true, waJid: checkRes.externalId }
                : account.channel === ChannelType.TELEGRAM
                  ? {
                      hasTelegram: true,
                      tgUserId: checkRes.externalId,
                      ...(checkRes.username ? { tgUsername: checkRes.username } : {}),
                    }
                  : { hasMax: true, maxUserId: checkRes.externalId }),
            },
          });
        }
      }
    }

    const conversation = await prisma.conversation.upsert({
      where: {
        workspaceId_contactId_channel_accountId: {
          workspaceId,
          contactId: contact.id,
          channel: account.channel,
          accountId: account.id,
        },
      },
      create: {
        workspaceId,
        contactId: contact.id,
        accountId: account.id,
        channel: account.channel,
        lastMessage: body?.trim()?.slice(0, 200) || null,
        lastMessageAt: new Date(),
      },
      update: {
        ...(body?.trim() ? { lastMessage: body.trim().slice(0, 200), lastMessageAt: new Date() } : {}),
        status: 'OPEN',
      },
      include: {
        contact: true,
        account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
      },
    });

    if (body?.trim()) {
      const text = body.trim();
      const message = await prisma.message.create({
        data: {
          conversationId: conversation.id,
          accountId: account.id,
          direction: MessageDirection.OUTGOING,
          body: text,
          status: MessageStatus.PENDING,
        },
      });
      emitToWorkspace(workspaceId, 'message:new', { conversation, message });
      await sendWorkerCommand(account.channel, {
        type: 'message.send',
        accountId: account.id,
        workspaceId,
        payload: {
          messageId: message.id,
          phone: contact.phone,
          waJid: contact.waJid,
          tgUserId: contact.tgUserId,
          maxUserId: contact.maxUserId,
          body: text,
          simulateTyping: true,
          typingStyle: 'quick',
        },
      });
    }

    return reply.status(201).send(conversation);
  });

  app.post('/api/conversations/sync', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const accounts = await prisma.channelAccount.findMany({
      where: {
        workspaceId,
        status: AccountStatus.CONNECTED,
        channel: { in: [ChannelType.TELEGRAM, ChannelType.MAX] },
      },
    });

    for (const acc of accounts) {
      await sendWorkerCommand(acc.channel, {
        type: 'chats.sync',
        accountId: acc.id,
        workspaceId,
        payload: { limit: 25 },
      });
    }

    return { ok: true, syncedAccounts: accounts.length };
  });

  app.get('/api/conversations/:id/messages', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };

    const conversation = await prisma.conversation.findFirst({
      where: { id, workspaceId },
    });
    if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

    if (conversation.unreadCount > 0) {
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { unreadCount: 0 },
      });
    }

    return prisma.message.findMany({
      where: { conversationId: conversation.id },
      orderBy: { createdAt: 'asc' },
      take: 300,
    });
  });

  app.post('/api/conversations/:id/messages', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const parsed = sendMessageSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Некорректные данные сообщения' });
    }

    const text = (parsed.data.body || '').trim();
    const { mediaBase64, mediaName, mediaMime } = parsed.data;
    if (!text && !mediaBase64) {
      return reply.status(400).send({ error: 'Введите текст или прикрепите файл' });
    }

    const conversation = await prisma.conversation.findFirst({
      where: { id, workspaceId },
      include: { contact: true, account: true },
    });
    if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

    let savedMedia: { url: string; mediaType: 'image' | 'document'; mime: string } | null = null;
    if (mediaBase64) {
      savedMedia = await saveBase64Media(mediaBase64, mediaName, mediaMime);
    }

    const preview =
      text || (savedMedia?.mediaType === 'image' ? '[Фото]' : `[Файл] ${mediaName || ''}`).trim();

    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        accountId: conversation.accountId,
        direction: MessageDirection.OUTGOING,
        body: text,
        mediaUrl: savedMedia?.url,
        mediaType: savedMedia?.mediaType,
        mediaName: mediaName || null,
        status: MessageStatus.PENDING,
      },
    });

    // Pause AI auto-reply for this chat if human operator stepped in
    const aiSettings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
    const shouldPauseAi = Boolean(aiSettings?.pauseOnHumanReply);
    if (shouldPauseAi) {
      cancelPendingAiReply(conversation.id);
    }

    const now = new Date();
    const updatedConversation = await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        lastMessage: preview.slice(0, 200),
        lastMessageAt: now,
        lastOutgoingAt: now,
        unreadCount: 0,
        ...(shouldPauseAi ? { aiEnabled: false } : {}),
      },
      include: {
        contact: true,
        account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
      },
    });

    emitToWorkspace(workspaceId, 'message:new', { conversation: updatedConversation, message });

    await sendWorkerCommand(conversation.channel, {
      type: 'message.send',
      accountId: conversation.accountId,
      workspaceId,
      payload: {
        messageId: message.id,
        phone: conversation.contact.phone,
        waJid: conversation.contact.waJid,
        tgUserId: conversation.contact.tgUserId,
        maxUserId: conversation.contact.maxUserId,
        body: text,
        simulateTyping: true,
        typingStyle: 'quick',
        ...(mediaBase64
          ? {
              mediaBase64,
              mediaName: mediaName || 'file',
              mediaMime: savedMedia?.mime || mediaMime || 'application/octet-stream',
            }
          : {}),
      },
    });

    return reply.status(201).send(message);
  });

  app.patch(
    '/api/conversations/:id/messages/:messageId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { workspaceId } = request.auth!;
      const { id, messageId } = request.params as { id: string; messageId: string };
      const bodyText = String((request.body as { body?: string })?.body || '').trim();
      if (!bodyText) {
        return reply.status(400).send({ error: 'Текст сообщения не может быть пустым' });
      }

      const conversation = await prisma.conversation.findFirst({
        where: { id, workspaceId },
        include: { contact: true },
      });
      if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

      const existing = await prisma.message.findFirst({
        where: { id: messageId, conversationId: conversation.id },
      });
      if (!existing) return reply.status(404).send({ error: 'Сообщение не найдено' });
      if (existing.direction !== MessageDirection.OUTGOING) {
        return reply.status(400).send({ error: 'Редактировать можно только исходящие сообщения' });
      }

      const updated = await prisma.message.update({
        where: { id: existing.id },
        data: { body: bodyText },
      });

      // Refresh conversation preview if this was the latest message
      const latest = await prisma.message.findFirst({
        where: { conversationId: conversation.id },
        orderBy: { createdAt: 'desc' },
        select: { id: true },
      });
      if (latest?.id === updated.id) {
        await prisma.conversation.update({
          where: { id: conversation.id },
          data: { lastMessage: bodyText.slice(0, 200) },
        });
      }

      emitToWorkspace(workspaceId, 'message:updated', updated);

      if (existing.externalId && existing.status !== MessageStatus.FAILED) {
        await sendWorkerCommand(conversation.channel, {
          type: 'message.edit',
          accountId: conversation.accountId,
          workspaceId,
          payload: {
            messageId: existing.id,
            externalId: existing.externalId,
            phone: conversation.contact.phone,
            waJid: conversation.contact.waJid,
            tgUserId: conversation.contact.tgUserId,
            maxUserId: conversation.contact.maxUserId,
            body: bodyText,
          },
        });
      }

      return updated;
    }
  );

  app.delete(
    '/api/conversations/:id/messages/:messageId',
    { preHandler: requireAuth },
    async (request, reply) => {
      const { workspaceId } = request.auth!;
      const { id, messageId } = request.params as { id: string; messageId: string };

      const conversation = await prisma.conversation.findFirst({
        where: { id, workspaceId },
        include: { contact: true },
      });
      if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

      const existing = await prisma.message.findFirst({
        where: { id: messageId, conversationId: conversation.id },
      });
      if (!existing) return reply.status(404).send({ error: 'Сообщение не найдено' });

      if (
        existing.externalId &&
        existing.direction === MessageDirection.OUTGOING &&
        existing.status !== MessageStatus.FAILED
      ) {
        await sendWorkerCommand(conversation.channel, {
          type: 'message.delete',
          accountId: conversation.accountId,
          workspaceId,
          payload: {
            messageId: existing.id,
            externalId: existing.externalId,
            phone: conversation.contact.phone,
            waJid: conversation.contact.waJid,
            tgUserId: conversation.contact.tgUserId,
            maxUserId: conversation.contact.maxUserId,
          },
        });
      }

      await prisma.message.delete({ where: { id: existing.id } });

      const remaining = await prisma.message.findFirst({
        where: { conversationId: conversation.id },
        orderBy: { createdAt: 'desc' },
        select: { body: true, createdAt: true },
      });
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: {
          lastMessage: remaining ? remaining.body.slice(0, 200) : '',
          ...(remaining ? { lastMessageAt: remaining.createdAt } : {}),
        },
      });

      emitToWorkspace(workspaceId, 'message:deleted', {
        conversationId: conversation.id,
        messageId: existing.id,
      });

      return { ok: true, id: existing.id };
    }
  );

  app.post('/api/conversations/:id/ai-suggest', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    try {
      const { generateConversationReply } = await import('../lib/ai');
      const suggestion = await generateConversationReply(workspaceId, id);
      return { suggestion };
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Не удалось сгенерировать ответ',
      });
    }
  });

  app.patch('/api/conversations/:id/ai', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const { aiEnabled } = (request.body as { aiEnabled?: boolean | null }) || {};

    const conversation = await prisma.conversation.findFirst({ where: { id, workspaceId } });
    if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

    const updated = await prisma.conversation.update({
      where: { id: conversation.id },
      data: { aiEnabled: aiEnabled === undefined ? null : aiEnabled },
      include: {
        contact: true,
        account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
      },
    });

    return updated;
  });

  app.patch('/api/conversations/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const { status } = (request.body as { status?: ConversationStatus }) || {};

    const conversation = await prisma.conversation.findFirst({ where: { id, workspaceId } });
    if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

    const updated = await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        ...(status ? { status } : {}),
      },
      include: {
        contact: true,
        account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
      },
    });

    return updated;
  });
}
