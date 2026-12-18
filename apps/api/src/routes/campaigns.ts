import { CampaignStatus, ChannelType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import { scheduleNextCampaignStep } from '../lib/campaign-queue';
import { emitToWorkspace } from '../lib/worker-bridge';

import { normalizePhone } from '../lib/phone';

const createCampaignSchema = z.object({
  name: z.string().min(1),
  template: z.string().min(1),
  useAiRewrite: z.boolean().optional().default(false),
  aiRewritePrompt: z.string().max(2000).optional(),
  channelPriority: z.array(z.nativeEnum(ChannelType)).min(1).default([ChannelType.TELEGRAM, ChannelType.WHATSAPP]),
  delayMinSec: z.number().int().min(1).max(3600).default(15),
  delayMaxSec: z.number().int().min(1).max(3600).default(45),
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

    return reply.status(201).send(campaign);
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

    emitToWorkspace(workspaceId, 'campaign:updated', updated);
    await scheduleNextCampaignStep(campaign.id, workspaceId, 0);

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
