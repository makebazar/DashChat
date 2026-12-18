import { AccountStatus, CampaignStatus, ChannelType, MessageDirection, MessageStatus, RecipientStatus } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { prisma } from './prisma';
import { getBullConnection } from './redis';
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

export function startCampaignWorker() {
  const worker = new Worker<CampaignJobData>(
    'campaign-send',
    async (job) => {
      const { campaignId, workspaceId } = job.data;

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

      let chosenAccount: (typeof connectedAccounts)[number] | null = null;
      let chosenChannel: ChannelType | null = null;

      for (const ch of campaign.channelPriority) {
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
          lastMessageAt: new Date(),
        },
        update: {
          lastMessage: text.slice(0, 200),
          lastMessageAt: new Date(),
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
