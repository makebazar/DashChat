import { AccountStatus, ChannelType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import { extractFirstName, normalizePhone } from '../lib/phone';
import { redis } from '../lib/redis';
import { emitToWorkspace, sendWorkerCommand } from '../lib/worker-bridge';

const importContactsSchema = z.object({
  contacts: z
    .array(
      z.object({
        phone: z.string(),
        name: z.string().optional(),
        tags: z.array(z.string()).optional(),
        notes: z.string().max(2000).optional(),
      })
    )
    .min(1)
    .max(5000),
});

const checkContactsSchema = z.object({
  contactIds: z.array(z.string()).optional(),
  phones: z.array(z.string()).optional(),
  recheckFalse: z.boolean().optional().default(false),
  channels: z
    .array(z.nativeEnum(ChannelType))
    .default([ChannelType.WHATSAPP, ChannelType.TELEGRAM, ChannelType.MAX]),
});

export async function contactRoutes(app: FastifyInstance) {
  app.get('/api/contacts', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const query = request.query as { search?: string; channel?: string; tag?: string };

    const where: Record<string, unknown> = { workspaceId };
    if (query.search) {
      where.OR = [
        { phone: { contains: query.search, mode: 'insensitive' } },
        { name: { contains: query.search, mode: 'insensitive' } },
      ];
    }
    if (query.channel === 'WHATSAPP') where.hasWhatsApp = true;
    if (query.channel === 'TELEGRAM') where.hasTelegram = true;
    if (query.channel === 'MAX') where.hasMax = true;
    if (query.tag) where.tags = { has: query.tag };

    return prisma.contact.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: 5000,
    });
  });

  app.post('/api/contacts/import', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = importContactsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }

    let imported = 0;
    let skipped = 0;

    for (const item of parsed.data.contacts) {
      const phone = normalizePhone(item.phone);
      if (!phone) {
        skipped++;
        continue;
      }
      await prisma.contact.upsert({
        where: { workspaceId_phone: { workspaceId, phone } },
        create: {
          workspaceId,
          phone,
          name: item.name?.trim() || null,
          tags: item.tags || [],
          notes: item.notes?.trim() || null,
        },
        update: {
          ...(item.name ? { name: item.name.trim() } : {}),
          ...(item.tags && item.tags.length > 0 ? { tags: item.tags } : {}),
          ...(item.notes !== undefined ? { notes: item.notes.trim() || null } : {}),
        },
      });
      imported++;
    }

    return { imported, skipped };
  });

  app.post('/api/contacts/check', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = checkContactsSchema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const { contactIds, phones, recheckFalse, channels } = parsed.data;

    const normalizedPhones =
      phones && phones.length > 0
        ? phones.map((p) => normalizePhone(p)).filter((p): p is string => Boolean(p))
        : [];

    const contacts = await prisma.contact.findMany({
      where: {
        workspaceId,
        ...(contactIds && contactIds.length > 0 ? { id: { in: contactIds } } : {}),
        ...(normalizedPhones.length > 0 ? { phone: { in: normalizedPhones } } : {}),
      },
      take: 5000,
    });

    if (contacts.length === 0) {
      return reply.status(400).send({ error: 'Нет контактов для проверки' });
    }

    const queued: Record<string, number> = {};
    const fromCache: Record<string, number> = {};
    const errors: string[] = [];

    for (const channel of channels) {
      const account = await prisma.channelAccount.findFirst({
        where: { workspaceId, channel, status: AccountStatus.CONNECTED },
      });

      const phonesToQuery: string[] = [];
      let cachedHits = 0;

      for (const c of contacts) {
        const cacheKey = `check:${channel}:${c.phone}`;
        const cachedRaw = await redis.get(cacheKey);
        if (cachedRaw) {
          const cached = JSON.parse(cachedRaw) as {
            exists: boolean;
            externalId?: string;
            username?: string;
          };
          // If recheckFalse is requested, drop cached negative results and re-query
          if (recheckFalse && !cached.exists) {
            await redis.del(cacheKey);
            phonesToQuery.push(c.phone);
            continue;
          }
          const updateData: Record<string, unknown> = { checkedAt: new Date() };
          if (channel === ChannelType.WHATSAPP) {
            updateData.hasWhatsApp = cached.exists;
            if (cached.externalId) updateData.waJid = cached.externalId;
          } else if (channel === ChannelType.TELEGRAM) {
            updateData.hasTelegram = cached.exists;
            if (cached.externalId) updateData.tgUserId = cached.externalId;
            if (cached.username) updateData.tgUsername = cached.username;
          } else if (channel === ChannelType.MAX) {
            updateData.hasMax = cached.exists;
            if (cached.externalId) updateData.maxUserId = cached.externalId;
          }
          const updated = await prisma.contact.update({
            where: { id: c.id },
            data: updateData,
          });
          emitToWorkspace(workspaceId, 'contact:updated', updated);
          cachedHits++;
        } else {
          // If already marked true in DB, skip redundant check
          if (
            (channel === ChannelType.WHATSAPP && c.hasWhatsApp === true) ||
            (channel === ChannelType.TELEGRAM && c.hasTelegram === true) ||
            (channel === ChannelType.MAX && c.hasMax === true)
          ) {
            cachedHits++;
            continue;
          }
          // If recheckFalse is false and already checked false in DB, skip
          if (
            !recheckFalse &&
            ((channel === ChannelType.WHATSAPP && c.hasWhatsApp === false) ||
              (channel === ChannelType.TELEGRAM && c.hasTelegram === false) ||
              (channel === ChannelType.MAX && c.hasMax === false))
          ) {
            cachedHits++;
            continue;
          }
          phonesToQuery.push(c.phone);
        }
      }

      fromCache[channel] = cachedHits;

      if (phonesToQuery.length > 0) {
        if (!account) {
          errors.push(`Нет подключённого аккаунта для ${channel}`);
          queued[channel] = 0;
          continue;
        }

        // Anti-fraud daily checker quota per account
        const dailyCap = channel === ChannelType.WHATSAPP ? 250 : 120;
        const todayStr = new Date().toISOString().slice(0, 10);
        const quotaKey = `checker:daily:${account.id}:${todayStr}`;
        const usedToday = Number((await redis.get(quotaKey)) || '0');
        const remainingQuota = Math.max(0, dailyCap - usedToday);

        if (remainingQuota <= 0) {
          errors.push(
            `Дневной антифрод-лимит проверки для ${channel} исчерпан (${dailyCap}/день). Продолжите завтра или подключите отдельный аккаунт.`
          );
          queued[channel] = 0;
          continue;
        }

        const phonesBatch = phonesToQuery.slice(0, remainingQuota);
        if (phonesBatch.length < phonesToQuery.length) {
          errors.push(
            `${channel}: в очередь взято ${phonesBatch.length} из ${phonesToQuery.length} (дневной антифрод-лимит ${dailyCap}/день)`
          );
        }

        await redis.incrby(quotaKey, phonesBatch.length);
        await redis.expire(quotaKey, 60 * 60 * 30);

        const nameByPhone: Record<string, string> = {};
        for (const c of contacts) {
          const clean = extractFirstName(c.name);
          if (clean) nameByPhone[c.phone] = clean;
        }
        const contactNames: Record<string, string> = {};
        for (const p of phonesBatch) {
          if (nameByPhone[p]) contactNames[p] = nameByPhone[p];
        }

        // Reset previous false status to null while rechecking so UI shows true progress
        if (recheckFalse) {
          const resetField =
            channel === ChannelType.WHATSAPP
              ? { hasWhatsApp: null }
              : channel === ChannelType.TELEGRAM
                ? { hasTelegram: null }
                : { hasMax: null };
          await prisma.contact.updateMany({
            where: { workspaceId, phone: { in: phonesBatch } },
            data: resetField,
          });
        }
        await sendWorkerCommand(channel, {
          type: 'contacts.check',
          accountId: account.id,
          workspaceId,
          payload: { phones: phonesBatch, contactNames },
        });
        queued[channel] = phonesBatch.length;
      } else {
        queued[channel] = 0;
      }
    }

    return { total: contacts.length, queued, fromCache, errors };
  });

  app.patch('/api/contacts/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const body =
      (request.body as { name?: string; tags?: string[]; notes?: string; aiMemory?: string[] }) || {};

    const existing = await prisma.contact.findFirst({ where: { id, workspaceId } });
    if (!existing) return reply.status(404).send({ error: 'Контакт не найден' });

    const updated = await prisma.contact.update({
      where: { id: existing.id },
      data: {
        ...(body.name !== undefined ? { name: body.name.trim() || null } : {}),
        ...(body.tags !== undefined ? { tags: body.tags.map((t) => t.trim()).filter(Boolean) } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
        ...(body.aiMemory !== undefined
          ? { aiMemory: body.aiMemory.map((f) => f.trim()).filter(Boolean).slice(0, 30) }
          : {}),
      },
    });

    emitToWorkspace(workspaceId, 'contact:updated', updated);
    return updated;
  });

  app.delete('/api/contacts/:id', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    await prisma.contact.deleteMany({ where: { id, workspaceId } });
    return { ok: true };
  });
}
