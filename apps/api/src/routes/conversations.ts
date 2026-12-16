import { ChannelType, ConversationStatus, MessageDirection, MessageStatus } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import { emitToWorkspace, sendWorkerCommand } from '../lib/worker-bridge';

const sendMessageSchema = z.object({
  body: z.string().min(1).max(4000),
});

export async function conversationRoutes(app: FastifyInstance) {
  app.get('/api/conversations', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const query = request.query as { channel?: string; status?: string; unreadOnly?: string };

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

    return prisma.conversation.findMany({
      where,
      include: {
        contact: true,
        account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
        assignedTo: { select: { id: true, name: true, email: true } },
      },
      orderBy: { lastMessageAt: 'desc' },
      take: 200,
    });
  });

  app.get('/api/conversations/:id/messages', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };

    const conversation = await prisma.conversation.findFirst({
      where: { id, workspaceId },
    });
    if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

    // Reset unread counter when opened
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
      return reply.status(400).send({ error: 'Текст сообщения не может быть пустым' });
    }

    const conversation = await prisma.conversation.findFirst({
      where: { id, workspaceId },
      include: { contact: true, account: true },
    });
    if (!conversation) return reply.status(404).send({ error: 'Чат не найден' });

    const body = parsed.data.body.trim();

    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        accountId: conversation.accountId,
        direction: MessageDirection.OUTGOING,
        body,
        status: MessageStatus.PENDING,
      },
    });

    const updatedConversation = await prisma.conversation.update({
      where: { id: conversation.id },
      data: {
        lastMessage: body.slice(0, 200),
        lastMessageAt: new Date(),
        unreadCount: 0,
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
        body,
      },
    });

    return reply.status(201).send(message);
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
