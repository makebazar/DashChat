import { AccountStatus, CampaignStatus, ChannelType, MessageDirection, MessageStatus, RecipientStatus } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { prisma } from './prisma';
import { getBullConnection, redis } from './redis';
import { extractFirstName, renderTemplate } from './phone';
import { emitToWorkspace, sendWorkerCommand } from './worker-bridge';

export function getEffectiveWarmupLimit(account: {
  dailyLimit: number;
  createdAt: Date;
  warmupEnabled?: boolean | null;
}): number {
  if (account.warmupEnabled === false) return account.dailyLimit;
  const ageDays = (Date.now() - account.createdAt.getTime()) / (1000 * 60 * 60 * 24);
  if (ageDays < 3) return Math.min(account.dailyLimit, 15);
  if (ageDays < 7) return Math.min(account.dailyLimit, 35);
  return account.dailyLimit;
}

export interface CampaignSafetyOptions {
  sendWindowStart?: number; // 0..23, default 10
  sendWindowEnd?: number;   // 1..24, default 22
  quietHoursEnabled?: boolean; // default true
  maxPerHour?: number;      // default 25 per account
  breakEvery?: number;      // default 15 messages
  breakMinSec?: number;     // default 180 (3 min)
  breakMaxSec?: number;     // default 360 (6 min)
  scheduledAt?: string | null;
}

const DEFAULT_SAFETY: Required<Omit<CampaignSafetyOptions, 'scheduledAt'>> = {
  sendWindowStart: 10,
  sendWindowEnd: 22,
  quietHoursEnabled: true,
  maxPerHour: 25,
  breakEvery: 15,
  breakMinSec: 180,
  breakMaxSec: 360,
};

export async function saveCampaignSafetyOptions(
  campaignId: string,
  opts: CampaignSafetyOptions
): Promise<void> {
  await redis.set(
    `campaign:opts:${campaignId}`,
    JSON.stringify({ ...DEFAULT_SAFETY, ...opts }),
    'EX',
    60 * 60 * 24 * 30
  );
}

export async function getCampaignSafetyOptions(
  campaignId: string
): Promise<Required<Omit<CampaignSafetyOptions, 'scheduledAt'>> & { scheduledAt?: string | null }> {
  try {
    const raw = await redis.get(`campaign:opts:${campaignId}`);
    if (raw) {
      return { ...DEFAULT_SAFETY, ...JSON.parse(raw) };
    }
  } catch {
    // ignore
  }
  return { ...DEFAULT_SAFETY, scheduledAt: null };
}

function getMsUntilSendWindow(
  timezone: string,
  startHour: number,
  endHour: number
): number {
  let safeTz = timezone || 'Europe/Moscow';
  const now = new Date();
  let curHour = 12;
  let curMin = 0;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: safeTz,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(now);
    curHour = Number(parts.find((p) => p.type === 'hour')?.value ?? '12');
    curMin = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  } catch {
    safeTz = 'Europe/Moscow';
  }

  if (curHour >= startHour && curHour < endHour) {
    return 0; // inside allowed window
  }

  // Calculate minutes until next startHour:00
  let hoursWait = startHour - curHour;
  if (hoursWait <= 0) hoursWait += 24;
  const minsWait = hoursWait * 60 - curMin;
  const jitterMs = Math.floor((60 + Math.random() * 240) * 1000); // +1..5 min natural jitter
  return Math.max(60_000, minsWait * 60_000 + jitterMs);
}

async function getAccountHourlyCount(accountId: string): Promise<number> {
  const hourKey = new Date().toISOString().slice(0, 13); // YYYY-MM-DDTHH
  const val = await redis.get(`campaign:hourly:${accountId}:${hourKey}`);
  return Number(val || 0);
}

async function incrementAccountHourlyCount(accountId: string): Promise<number> {
  const hourKey = new Date().toISOString().slice(0, 13);
  const key = `campaign:hourly:${accountId}:${hourKey}`;
  const count = await redis.incr(key);
  await redis.expire(key, 3700);
  return count;
}

export async function quarantineAccount(
  accountId: string,
  reason: string,
  hours = 24
): Promise<void> {
  const ttlSec = Math.max(300, Math.round(hours * 3600));
  await redis.set(`account:quarantine:${accountId}`, reason.slice(0, 300), 'EX', ttlSec);
}

export async function isAccountQuarantined(accountId: string): Promise<boolean> {
  const val = await redis.get(`account:quarantine:${accountId}`);
  return Boolean(val);
}

async function resetSentTodayIfNeeded(): Promise<void> {
  try {
    const todayKey = new Date().toISOString().slice(0, 10); // YYYY-MM-DD (UTC)
    const lastReset = await redis.get('campaign:last_sent_today_reset');
    if (lastReset === todayKey) return;
    await prisma.channelAccount.updateMany({
      where: { sentToday: { gt: 0 } },
      data: { sentToday: 0 },
    });
    await redis.set('campaign:last_sent_today_reset', todayKey, 'EX', 60 * 60 * 48);
    console.log(`[campaign-queue] Daily sentToday counters reset for ${todayKey}`);
  } catch (err) {
    console.error('[campaign-queue] Failed to reset sentToday:', err);
  }
}

export const campaignQueue = new Queue('campaign-send', {
  connection: getBullConnection(),
});

interface CampaignJobData {
  campaignId: string;
  workspaceId: string;
}

interface FallbackJobData {
  workspaceId: string;
  recipientId: string;
  accountId: string;
  channel: ChannelType;
  text: string;
}

export async function scheduleNextCampaignStep(campaignId: string, workspaceId: string, delayMs = 0) {
  await campaignQueue.add(
    'send-next',
    { campaignId, workspaceId } satisfies CampaignJobData,
    {
      delay: Math.max(0, Math.round(delayMs)),
      removeOnComplete: true,
      removeOnFail: 100,
    }
  );
}

async function executeFallbackSend(data: FallbackJobData) {
  const { workspaceId, recipientId, accountId, channel, text } = data;
  const rec = await prisma.campaignRecipient.findUnique({
    where: { id: recipientId },
    include: { contact: true, campaign: true },
  });
  if (!rec || !rec.contact || !rec.campaign) return;
  if (rec.campaign.status === CampaignStatus.PAUSED) return;

  const account = await prisma.channelAccount.findFirst({
    where: { id: accountId, workspaceId, status: AccountStatus.CONNECTED },
  });
  if (!account) return;

  const now = new Date();
  const conversation = await prisma.conversation.upsert({
    where: {
      workspaceId_contactId_channel_accountId: {
        workspaceId,
        contactId: rec.contact.id,
        channel,
        accountId: account.id,
      },
    },
    create: {
      workspaceId,
      contactId: rec.contact.id,
      accountId: account.id,
      channel,
      lastMessage: text.slice(0, 200),
      lastMessageAt: now,
      lastOutgoingAt: now,
    },
    update: {
      lastMessage: text.slice(0, 200),
      lastMessageAt: now,
      lastOutgoingAt: now,
    },
    include: {
      contact: true,
      account: { select: { id: true, label: true, channel: true, phone: true } },
    },
  });

  const message = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      accountId: account.id,
      direction: MessageDirection.OUTGOING,
      body: text,
      status: MessageStatus.PENDING,
    },
  });

  await prisma.$transaction([
    prisma.campaignRecipient.update({
      where: { id: recipientId },
      data: {
        status: RecipientStatus.QUEUED,
        usedChannel: channel,
        accountId: account.id,
        error: null,
      },
    }),
    prisma.channelAccount.update({
      where: { id: account.id },
      data: { sentToday: { increment: 1 } },
    }),
  ]);

  emitToWorkspace(workspaceId, 'message:new', { conversation, message });

  await sendWorkerCommand(channel, {
    type: 'message.send',
    accountId: account.id,
    workspaceId,
    payload: {
      messageId: message.id,
      recipientId,
      phone: rec.contact.phone,
      waJid: rec.contact.waJid,
      tgUserId: rec.contact.tgUserId,
      maxUserId: rec.contact.maxUserId,
      contactName: extractFirstName(rec.contact.name) || undefined,
      body: text,
      simulateTyping: true,
      typingStyle: 'campaign',
    },
  });
}

export function startCampaignWorker() {
  const worker = new Worker<CampaignJobData | FallbackJobData>(
    'campaign-send',
    async (job) => {
      if (job.name === 'fallback-send') {
        await executeFallbackSend(job.data as FallbackJobData);
        return;
      }

      const { campaignId, workspaceId } = job.data as CampaignJobData;

      const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
      });

      if (!campaign || campaign.status !== CampaignStatus.RUNNING) {
        return;
      }

      const safety = await getCampaignSafetyOptions(campaignId);

      // Anti-ban #1: Quiet hours check (never spam guests at night)
      if (safety.quietHoursEnabled) {
        const aiCfg = await prisma.aiSettings.findUnique({
          where: { workspaceId },
          select: { timezone: true },
        });
        const tz = (aiCfg as { timezone?: string } | null)?.timezone || 'Europe/Moscow';
        const waitMs = getMsUntilSendWindow(tz, safety.sendWindowStart, safety.sendWindowEnd);
        if (waitMs > 0) {
          console.log(
            `[campaign-queue] Campaign ${campaignId} paused for quiet hours (${safety.sendWindowStart}:00-${safety.sendWindowEnd}:00 ${tz}), resuming in ${Math.round(waitMs / 60000)}m`
          );
          await scheduleNextCampaignStep(campaignId, workspaceId, waitMs);
          return;
        }
      }

      // Pick next pending recipient
      const recipient = await prisma.campaignRecipient.findFirst({
        where: { campaignId, status: RecipientStatus.PENDING },
        include: { contact: true },
        orderBy: { createdAt: 'asc' },
      });

      if (!recipient) {
        const completed = await prisma.campaign.update({
          where: { id: campaignId },
          data: { status: CampaignStatus.COMPLETED },
        });
        emitToWorkspace(workspaceId, 'campaign:updated', completed);
        return;
      }

      // Cascade channel selection based on campaign.channelPriority
      const connectedAccounts = await prisma.channelAccount.findMany({
        where: {
          workspaceId,
          status: AccountStatus.CONNECTED,
        },
        orderBy: { sentToday: 'asc' },
      });

      // Step 0 (anti-fraud): Prefer a channel where the guest already replied to us before.
      // Messaging an existing active thread has near-zero spam/ban risk.
      const existingActiveConvs = await prisma.conversation.findMany({
        where: {
          workspaceId,
          contactId: recipient.contact.id,
          channel: { in: campaign.channelPriority },
          messages: { some: { direction: MessageDirection.INCOMING } },
        },
        orderBy: { lastMessageAt: 'desc' },
        select: { channel: true },
        take: 3,
      });

      const orderedChannels: ChannelType[] = [];
      for (const c of existingActiveConvs) {
        if (!orderedChannels.includes(c.channel)) orderedChannels.push(c.channel);
      }
      for (const ch of campaign.channelPriority) {
        if (!orderedChannels.includes(ch)) orderedChannels.push(ch);
      }

      let chosenAccount: (typeof connectedAccounts)[number] | null = null;
      let chosenChannel: ChannelType | null = null;
      let hourlyCappedOnly = false;
      let hitWarmupLimit = false;
      let hitDailyLimit = false;
      let hitQuarantine = false;
      let hadConnectedForEligibleChannel = false;

      for (const ch of orderedChannels) {
        // Respect known check results: skip if explicitly false
        if (ch === ChannelType.WHATSAPP && recipient.contact.hasWhatsApp === false) continue;
        if (ch === ChannelType.TELEGRAM && recipient.contact.hasTelegram === false) continue;
        if (ch === ChannelType.MAX && recipient.contact.hasMax === false) continue;

        const chAccounts = connectedAccounts.filter((acc) => acc.channel === ch);
        if (chAccounts.length > 0) hadConnectedForEligibleChannel = true;

        // Anti-ban #2: Warm-up daily limit + quarantine check + hourly velocity cap
        const dailyCandidates: typeof chAccounts = [];
        for (const acc of chAccounts) {
          const effLimit = getEffectiveWarmupLimit(acc);
          if (acc.sentToday < effLimit) {
            dailyCandidates.push(acc);
          } else if (acc.warmupEnabled && effLimit < acc.dailyLimit) {
            hitWarmupLimit = true;
          } else {
            hitDailyLimit = true;
          }
        }

        for (const acc of dailyCandidates) {
          if (await isAccountQuarantined(acc.id)) {
            hitQuarantine = true;
            continue;
          }
          const hrCount = await getAccountHourlyCount(acc.id);
          if (hrCount < safety.maxPerHour) {
            chosenAccount = acc;
            chosenChannel = ch;
            break;
          } else {
            hourlyCappedOnly = true;
          }
        }
        if (chosenAccount) break;
      }

      if (!chosenAccount || !chosenChannel) {
        // If accounts are only resting due to hourly cap, wait 10-15 min instead of skipping the guest
        if (hourlyCappedOnly) {
          const coolMs = Math.floor((10 + Math.random() * 5) * 60_000);
          console.log(`[campaign-queue] Campaign ${campaignId} hit hourly cap (${safety.maxPerHour}/h), cooling for ${Math.round(coolMs / 60000)}m`);
          await scheduleNextCampaignStep(campaignId, workspaceId, coolMs);
          return;
        }

        let skipReason = 'Нет доступного канала для этого номера';
        if (hitWarmupLimit) {
          skipReason =
            'Достигнут дневной лимит прогрева нового аккаунта (15/35 в день) — отключите прогрев или увеличьте лимит в Настройках → Аккаунты';
        } else if (hitDailyLimit) {
          skipReason =
            'Достигнут дневной лимит рассылки аккаунта — увеличьте лимит или сбросьте счётчик в Настройках → Аккаунты';
        } else if (hitQuarantine) {
          skipReason = 'Аккаунт на временной паузе (антибан-карантин после серии ошибок)';
        } else if (!hadConnectedForEligibleChannel) {
          skipReason = 'Нет подключённого аккаунта в доступных для этого гостя каналах';
        }

        await prisma.$transaction([
          prisma.campaignRecipient.update({
            where: { id: recipient.id },
            data: {
              status: RecipientStatus.SKIPPED,
              error: skipReason,
            },
          }),
          prisma.campaign.update({
            where: { id: campaignId },
            data: { failedCount: { increment: 1 } },
          }),
        ]);

        // Anti-ban #3: Circuit breaker — auto-pause if 5 consecutive recipients fail/skip
        const consecKey = `campaign:consec_fail:${campaignId}`;
        const fails = await redis.incr(consecKey);
        await redis.expire(consecKey, 1800);
        if (fails >= 5) {
          const paused = await prisma.campaign.update({
            where: { id: campaignId },
            data: { status: CampaignStatus.PAUSED },
          });
          emitToWorkspace(workspaceId, 'campaign:updated', paused);
          console.warn(`[campaign-queue] Circuit breaker auto-paused campaign ${campaignId} after ${fails} consecutive skips/failures`);
          return;
        }

        // Continue to next recipient
        await scheduleNextCampaignStep(campaignId, workspaceId, 1500);
        return;
      }

      // Reset consecutive-failure counter on valid send
      await redis.del(`campaign:consec_fail:${campaignId}`).catch(() => {});

      let text =
        recipient.customText?.trim() ||
        renderTemplate(campaign.template, {
          name: recipient.contact.name,
          phone: recipient.contact.phone,
        });

      if (campaign.useAiRewrite) {
        const { rewriteCampaignMessage } = await import('./ai');
        text = await rewriteCampaignMessage(
          workspaceId,
          text,
          { name: recipient.contact.name, phone: recipient.contact.phone },
          campaign.aiRewritePrompt
        );
      }

      // Upsert conversation so outgoing message appears in Unified Inbox immediately
      const now = new Date();
      const conversation = await prisma.conversation.upsert({
        where: {
          workspaceId_contactId_channel_accountId: {
            workspaceId,
            contactId: recipient.contact.id,
            channel: chosenChannel,
            accountId: chosenAccount.id,
          },
        },
        create: {
          workspaceId,
          contactId: recipient.contact.id,
          accountId: chosenAccount.id,
          channel: chosenChannel,
          lastMessage: text.slice(0, 200),
          lastMessageAt: now,
          lastOutgoingAt: now,
        },
        update: {
          lastMessage: text.slice(0, 200),
          lastMessageAt: now,
          lastOutgoingAt: now,
        },
        include: {
          contact: true,
          account: { select: { id: true, label: true, channel: true, phone: true } },
        },
      });

      const message = await prisma.message.create({
        data: {
          conversationId: conversation.id,
          accountId: chosenAccount.id,
          direction: MessageDirection.OUTGOING,
          body: text,
          status: MessageStatus.PENDING,
        },
      });

      await prisma.$transaction([
        prisma.campaignRecipient.update({
          where: { id: recipient.id },
          data: {
            status: RecipientStatus.QUEUED,
            usedChannel: chosenChannel,
            accountId: chosenAccount.id,
          },
        }),
        prisma.channelAccount.update({
          where: { id: chosenAccount.id },
          data: { sentToday: { increment: 1 } },
        }),
      ]);

      await incrementAccountHourlyCount(chosenAccount.id);
      await redis.sadd(`campaign:tried:${recipient.id}`, chosenChannel);
      await redis.expire(`campaign:tried:${recipient.id}`, 60 * 60 * 24);

      emitToWorkspace(workspaceId, 'message:new', { conversation, message });

      await sendWorkerCommand(chosenChannel, {
        type: 'message.send',
        accountId: chosenAccount.id,
        workspaceId,
        payload: {
          messageId: message.id,
          recipientId: recipient.id,
          phone: recipient.contact.phone,
          waJid: recipient.contact.waJid,
          tgUserId: recipient.contact.tgUserId,
          maxUserId: recipient.contact.maxUserId,
          contactName: extractFirstName(recipient.contact.name) || undefined,
          body: text,
          simulateTyping: true,
          typingStyle: 'campaign',
        },
      });

      // Schedule next recipient with random anti-ban delay + human micro-batch break every N messages
      const minMs = Math.max(5, campaign.delayMinSec) * 1000;
      const maxMs = Math.max(minMs, campaign.delayMaxSec * 1000);
      let nextDelay = Math.floor(minMs + Math.random() * (maxMs - minMs));

      const batchKey = `campaign:batch:${campaignId}`;
      const batchCount = await redis.incr(batchKey);
      await redis.expire(batchKey, 60 * 60 * 24);
      if (safety.breakEvery > 0 && batchCount % safety.breakEvery === 0) {
        const bMin = Math.max(60, safety.breakMinSec) * 1000;
        const bMax = Math.max(bMin, safety.breakMaxSec * 1000);
        const breakMs = Math.floor(bMin + Math.random() * (bMax - bMin));
        nextDelay += breakMs;
        console.log(
          `[campaign-queue] Anti-ban break after ${batchCount} msgs in campaign ${campaignId}: +${Math.round(breakMs / 1000)}s`
        );
      }

      await scheduleNextCampaignStep(campaignId, workspaceId, nextDelay);
    },
    {
      connection: getBullConnection(),
      concurrency: 10,
    }
  );

  worker.on('failed', (job, err) => {
    console.error(`[campaign-queue] Job ${job?.id} failed:`, err);
  });

  // Daily midnight reset for ChannelAccount.sentToday
  resetSentTodayIfNeeded().catch(() => {});
  setInterval(() => {
    resetSentTodayIfNeeded().catch(() => {});
  }, 5 * 60_000);

  console.log('[campaign-queue] BullMQ campaign worker started');
  return worker;
}

/**
 * Automatic cascade fallback when a campaign message fails to deliver on one channel
 * (e.g. Telegram phone hidden / not registered).
 * - Cleans up the failed message and deletes the conversation if it has no other messages.
 * - Refunds sentToday on the failed account.
 * - Waits an anti-fraud jitter delay (3.5-7.5s) before trying the next channel in priority.
 */
export async function fallbackCampaignRecipient(opts: {
  workspaceId: string;
  recipientId: string;
  failedMessageId?: string;
  failedAccountId: string;
  failedChannel: ChannelType;
}): Promise<boolean> {
  const { workspaceId, recipientId, failedMessageId, failedAccountId, failedChannel } = opts;

  const rec = await prisma.campaignRecipient.findUnique({
    where: { id: recipientId },
    include: {
      contact: true,
      campaign: true,
    },
  });
  if (!rec || !rec.campaign || !rec.contact) return false;
  if (rec.campaign.status === CampaignStatus.PAUSED) {
    return false;
  }

  const triedKey = `campaign:tried:${recipientId}`;
  await redis.sadd(triedKey, failedChannel);
  await redis.expire(triedKey, 60 * 60 * 24);
  const triedSet = new Set(await redis.smembers(triedKey));

  const connectedAccounts = await prisma.channelAccount.findMany({
    where: {
      workspaceId,
      status: AccountStatus.CONNECTED,
    },
    orderBy: { sentToday: 'asc' },
  });

  let nextAccount: (typeof connectedAccounts)[number] | null = null;
  let nextChannel: ChannelType | null = null;

  for (const ch of rec.campaign.channelPriority) {
    if (triedSet.has(ch)) continue;
    if (ch === ChannelType.WHATSAPP && rec.contact.hasWhatsApp === false) continue;
    if (ch === ChannelType.TELEGRAM && rec.contact.hasTelegram === false) continue;
    if (ch === ChannelType.MAX && rec.contact.hasMax === false) continue;

    const candidates = connectedAccounts.filter(
      (acc) => acc.channel === ch && acc.sentToday < getEffectiveWarmupLimit(acc)
    );
    for (const acc of candidates) {
      if (await isAccountQuarantined(acc.id)) continue;
      nextAccount = acc;
      nextChannel = ch;
      break;
    }
    if (nextAccount) break;
  }

  if (!nextAccount || !nextChannel) {
    return false;
  }

  // Capture exact message text before deleting the failed message
  let text =
    rec.customText?.trim() ||
    renderTemplate(rec.campaign.template, {
      name: rec.contact.name,
      phone: rec.contact.phone,
    });

  if (failedMessageId) {
    const failedMsg = await prisma.message.findUnique({
      where: { id: failedMessageId },
      select: { id: true, body: true, conversationId: true },
    });
    if (failedMsg) {
      if (failedMsg.body?.trim()) text = failedMsg.body;
      await prisma.message.delete({ where: { id: failedMsg.id } }).catch(() => {});

      // Delete the failed conversation if it has no other messages left
      const remaining = await prisma.message.findFirst({
        where: { conversationId: failedMsg.conversationId },
        orderBy: { createdAt: 'desc' },
        select: { body: true, createdAt: true },
      });
      if (!remaining) {
        await prisma.conversation
          .delete({ where: { id: failedMsg.conversationId } })
          .catch(() => {});
        emitToWorkspace(workspaceId, 'conversation:deleted', {
          conversationId: failedMsg.conversationId,
        });
      } else {
        await prisma.conversation
          .update({
            where: { id: failedMsg.conversationId },
            data: {
              lastMessage: remaining.body.slice(0, 200),
              lastMessageAt: remaining.createdAt,
            },
          })
          .catch(() => {});
      }
    }
  }

  // Refund daily counter on the failed account
  await prisma.channelAccount
    .updateMany({
      where: { id: failedAccountId, sentToday: { gt: 0 } },
      data: { sentToday: { decrement: 1 } },
    })
    .catch(() => {});

  // Mark next channel as tried immediately to prevent race conditions
  await redis.sadd(triedKey, nextChannel);
  await redis.expire(triedKey, 60 * 60 * 24);

  const chosenAccount = nextAccount;
  const chosenChannel = nextChannel;

  // Anti-fraud jitter delay (3.5 - 7.5 sec) via durable BullMQ delayed job (survives restarts/deploys)
  const jitterMs = Math.floor(3500 + Math.random() * 4000);
  await campaignQueue.add(
    'fallback-send',
    {
      workspaceId,
      recipientId,
      accountId: chosenAccount.id,
      channel: chosenChannel,
      text,
    } satisfies FallbackJobData,
    {
      delay: jitterMs,
      removeOnComplete: true,
      removeOnFail: 100,
    }
  );

  return true;
}
