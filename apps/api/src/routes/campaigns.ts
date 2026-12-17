import { CampaignStatus, ChannelType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import { scheduleNextCampaignStep } from '../lib/campaign-queue';
import { emitToWorkspace } from '../lib/worker-bridge';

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
    } = parsed.data;

    const contacts = await prisma.contact.findMany({
      where: {
        workspaceId,
        ...(contactIds && contactIds.length > 0 ? { id: { in: contactIds } } : {}),
        ...(tag ? { tags: { has: tag } } : {}),
      },
      select: { id: true },
    });

    if (contacts.length === 0) {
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
        totalCount: contacts.length,
        recipients: {
          createMany: {
            data: contacts.map((c) => ({ contactId: c.id })),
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
