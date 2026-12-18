import { AccountStatus, CampaignStatus, ChannelType, MessageDirection, MessageStatus, RecipientStatus } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { prisma } from './prisma';
import { getBullConnection, redis } from './redis';
import { extractFirstName, renderTemplate } from './phone';
import { emitToWorkspace, sendWorkerCommand } from './worker-bridge';

function getEffectiveWarmupLimit(account: { dailyLimit: number; createdAt: Date }): number {
  const ageDays = (Date.now() - account.createdAt.getTime()) / (1000 * 60 * 60 * 24);
  if (ageDays < 3) return Math.min(account.dailyLimit, 15);
  if (ageDays < 7) return Math.min(account.dailyLimit, 35);
  return account.dailyLimit;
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
      delay: delayMs,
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

      for (const ch of orderedChannels) {
        // Respect known check results: skip if explicitly false
        if (ch === ChannelType.WHATSAPP && recipient.contact.hasWhatsApp === false) continue;
        if (ch === ChannelType.TELEGRAM && recipient.contact.hasTelegram === false) continue;
        if (ch === ChannelType.MAX && recipient.contact.hasMax === false) continue;

        // Find connected account under daily warm-up limit
        const candidate = connectedAccounts.find(
          (acc) => acc.channel === ch && acc.sentToday < getEffectiveWarmupLimit(acc)
        );
        if (candidate) {
          chosenAccount = candidate;
          chosenChannel = ch;
          break;
        }
      }

      if (!chosenAccount || !chosenChannel) {
        await prisma.$transaction([
          prisma.campaignRecipient.update({
            where: { id: recipient.id },
            data: {
              status: RecipientStatus.SKIPPED,
              error: 'No available channel or all accounts reached daily limit',
            },
          }),
          prisma.campaign.update({
            where: { id: campaignId },
            data: { failedCount: { increment: 1 } },
          }),
        ]);
        // Continue immediately to next recipient
        await scheduleNextCampaignStep(campaignId, workspaceId, 500);
        return;
      }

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

      // Schedule next recipient with random anti-ban delay
      const minMs = Math.max(1, campaign.delayMinSec) * 1000;
      const maxMs = Math.max(minMs, campaign.delayMaxSec * 1000);
      const nextDelay = Math.floor(minMs + Math.random() * (maxMs - minMs));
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

    const candidate = connectedAccounts.find(
      (acc) => acc.channel === ch && acc.sentToday < getEffectiveWarmupLimit(acc)
    );
    if (candidate) {
      nextAccount = candidate;
      nextChannel = ch;
      break;
    }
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
