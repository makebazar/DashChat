import { AccountStatus, CampaignStatus, ChannelType, MessageDirection, MessageStatus } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import {
  getCampaignSafetyOptions,
  isAccountQuarantined,
  saveCampaignSafetyOptions,
  scheduleNextCampaignStep,
} from '../lib/campaign-queue';
import { emitToWorkspace, sendWorkerCommand } from '../lib/worker-bridge';

import { normalizePhone } from '../lib/phone';

const createCampaignSchema = z.object({
  name: z.string().min(1),
  template: z.string().min(1),
  useAiRewrite: z.boolean().optional().default(false),
  aiRewritePrompt: z.string().max(2000).optional(),
  channelPriority: z.array(z.nativeEnum(ChannelType)).min(1).default([ChannelType.TELEGRAM, ChannelType.WHATSAPP]),
  delayMinSec: z.number().int().min(5).max(3600).default(45),
  delayMaxSec: z.number().int().min(5).max(3600).default(90),
  quietHoursEnabled: z.boolean().optional().default(true),
  sendWindowStart: z.number().int().min(0).max(23).optional().default(10),
  sendWindowEnd: z.number().int().min(1).max(24).optional().default(22),
  maxPerHour: z.number().int().min(5).max(120).optional().default(25),
  breakEvery: z.number().int().min(0).max(100).optional().default(15),
  scheduledAt: z.string().nullable().optional(),
  contactIds: z.array(z.string()).optional(),
  tag: z.string().optional(),
  recipients: z
    .array(
      z.object({
        phone: z.string().min(5),
        name: z.string().optional(),
        text: z.string().optional(),
      })
    )
    .max(5000)
    .optional(),
});

export async function campaignRoutes(app: FastifyInstance) {
  app.get('/api/campaigns', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    return prisma.campaign.findMany({
      where: { workspaceId },
      orderBy: { createdAt: 'desc' },
    });
  });

  app.get('/api/campaigns/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const campaign = await prisma.campaign.findFirst({
      where: { id, workspaceId },
      include: {
        recipients: {
          orderBy: { updatedAt: 'desc' },
          include: {
            contact: {
              select: { id: true, name: true, phone: true },
            },
          },
        },
      },
    });
    if (!campaign) return reply.status(404).send({ error: 'Кампания не найдена' });
    return campaign;
  });

  app.post('/api/campaigns', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = createCampaignSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const {
      name,
      template,
      useAiRewrite,
      aiRewritePrompt,
      channelPriority,
      delayMinSec,
      delayMaxSec,
      quietHoursEnabled,
      sendWindowStart,
      sendWindowEnd,
      maxPerHour,
      breakEvery,
      scheduledAt,
      contactIds,
      tag,
      recipients,
    } = parsed.data;

    let recipientRows: Array<{ contactId: string; customText?: string | null }> = [];

    if (recipients && recipients.length > 0) {
      const seenPhones = new Set<string>();
      for (const r of recipients) {
        const phone = normalizePhone(r.phone);
        if (!phone || seenPhones.has(phone)) continue;
        seenPhones.add(phone);
        const contact = await prisma.contact.upsert({
          where: { workspaceId_phone: { workspaceId, phone } },
          create: {
            workspaceId,
            phone,
            name: r.name?.trim() || null,
          },
          update: {
            ...(r.name?.trim() ? { name: r.name.trim() } : {}),
          },
          select: { id: true },
        });
        recipientRows.push({
          contactId: contact.id,
          customText: r.text?.trim() || null,
        });
      }
    } else {
      const contacts = await prisma.contact.findMany({
        where: {
          workspaceId,
          ...(contactIds && contactIds.length > 0 ? { id: { in: contactIds } } : {}),
          ...(tag ? { tags: { has: tag } } : {}),
        },
        select: { id: true },
      });
      recipientRows = contacts.map((c) => ({ contactId: c.id }));
    }

    if (recipientRows.length === 0) {
      return reply.status(400).send({ error: 'Нет контактов для создания рассылки' });
    }

    const campaign = await prisma.campaign.create({
      data: {
        workspaceId,
        name: name.trim(),
        template,
        useAiRewrite,
        aiRewritePrompt: aiRewritePrompt?.trim() || null,
        channelPriority,
        delayMinSec,
        delayMaxSec: Math.max(delayMinSec, delayMaxSec),
        totalCount: recipientRows.length,
        recipients: {
          createMany: {
            data: recipientRows,
            skipDuplicates: true,
          },
        },
      },
    });

    await saveCampaignSafetyOptions(campaign.id, {
      quietHoursEnabled,
      sendWindowStart,
      sendWindowEnd,
      maxPerHour,
      breakEvery,
      scheduledAt: scheduledAt || null,
    });

    return reply.status(201).send(campaign);
  });

  app.post('/api/campaigns/test-send', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const body = (request.body as {
      phone?: string;
      text?: string;
      channelPriority?: ChannelType[];
    }) || {};
    const phone = normalizePhone(body.phone || '');
    const text = (body.text || '').trim();
    if (!phone || !text) {
      return reply.status(400).send({ ok: false, error: 'Укажите номер телефона и текст сообщения' });
    }

    const priority: ChannelType[] =
      Array.isArray(body.channelPriority) && body.channelPriority.length > 0
        ? body.channelPriority
        : [ChannelType.TELEGRAM, ChannelType.WHATSAPP, ChannelType.MAX];

    const connected = await prisma.channelAccount.findMany({
      where: { workspaceId, status: AccountStatus.CONNECTED, channel: { in: priority } },
      orderBy: { sentToday: 'asc' },
    });

    let chosen: (typeof connected)[number] | null = null;
    for (const ch of priority) {
      const candidates = connected.filter((a) => a.channel === ch);
      for (const acc of candidates) {
        if (await isAccountQuarantined(acc.id)) continue;
        chosen = acc;
        break;
      }
      if (chosen) break;
    }
    if (!chosen) {
      return reply.status(400).send({
        ok: false,
        error: 'Нет активных (не в карантине) аккаунтов в выбранных каналах',
      });
    }

    const contact = await prisma.contact.upsert({
      where: { workspaceId_phone: { workspaceId, phone } },
      create: { workspaceId, phone, name: 'Тест рассылки' },
      update: {},
    });

    const now = new Date();
    const conversation = await prisma.conversation.upsert({
      where: {
        workspaceId_contactId_channel_accountId: {
          workspaceId,
          contactId: contact.id,
          channel: chosen.channel,
          accountId: chosen.id,
        },
      },
      create: {
        workspaceId,
        contactId: contact.id,
        accountId: chosen.id,
        channel: chosen.channel,
        lastMessage: text.slice(0, 200),
        lastMessageAt: now,
        lastOutgoingAt: now,
      },
      update: {
        lastMessage: text.slice(0, 200),
        lastMessageAt: now,
        lastOutgoingAt: now,
      },
    });

    const message = await prisma.message.create({
      data: {
        conversationId: conversation.id,
        accountId: chosen.id,
        direction: MessageDirection.OUTGOING,
        body: text,
        status: MessageStatus.PENDING,
      },
    });

    await sendWorkerCommand(chosen.channel, {
      type: 'message.send',
      accountId: chosen.id,
      workspaceId,
      payload: {
        messageId: message.id,
        phone: contact.phone,
        waJid: contact.waJid,
        tgUserId: contact.tgUserId,
        maxUserId: contact.maxUserId,
        body: text,
        simulateTyping: false,
        typingStyle: 'quick',
      },
    });

    // Wait up to 5s for honest delivery status from the worker
    let finalMsg = message;
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const fresh = await prisma.message.findUnique({ where: { id: message.id } });
      if (!fresh) break;
      finalMsg = fresh;
      if (fresh.status !== MessageStatus.PENDING || fresh.error) {
        break;
      }
    }

    if (finalMsg.status === MessageStatus.FAILED || finalMsg.error) {
      return reply.status(400).send({
        ok: false,
        channel: chosen.channel,
        accountLabel: chosen.label,
        error:
          finalMsg.error ||
          `Не удалось доставить через ${chosen.channel} (${chosen.label}) — проверьте подключение и прокси`,
      });
    }

    return {
      ok: true,
      channel: chosen.channel,
      accountLabel: chosen.label,
      phone,
      status: finalMsg.status,
    };
  });

  app.post('/api/campaigns/:id/start', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };

    const campaign = await prisma.campaign.findFirst({ where: { id, workspaceId } });
    if (!campaign) return reply.status(404).send({ error: 'Кампания не найдена' });

    const updated = await prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: CampaignStatus.RUNNING },
    });

    const safety = await getCampaignSafetyOptions(campaign.id);
    let initialDelayMs = 0;
    if (safety.scheduledAt) {
      const targetMs = new Date(safety.scheduledAt).getTime();
      if (Number.isFinite(targetMs) && targetMs > Date.now()) {
        initialDelayMs = targetMs - Date.now();
      }
    }

    emitToWorkspace(workspaceId, 'campaign:updated', updated);
    await scheduleNextCampaignStep(campaign.id, workspaceId, initialDelayMs);

    return updated;
  });

  app.post('/api/campaigns/:id/pause', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };

    const campaign = await prisma.campaign.findFirst({ where: { id, workspaceId } });
    if (!campaign) return reply.status(404).send({ error: 'Кампания не найдена' });

    const updated = await prisma.campaign.update({
      where: { id: campaign.id },
      data: { status: CampaignStatus.PAUSED },
    });

    emitToWorkspace(workspaceId, 'campaign:updated', updated);
    return updated;
  });

  app.delete('/api/campaigns/:id', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    await prisma.campaign.deleteMany({ where: { id, workspaceId } });
    return { ok: true };
  });
}
