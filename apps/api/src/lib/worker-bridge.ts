import { AccountStatus, ChannelType, MessageDirection, MessageStatus, RecipientStatus } from '@prisma/client';
import { Server as SocketIOServer } from 'socket.io';
import { prisma } from './prisma';
import { redis, redisPub, redisSub } from './redis';
import { normalizePhone } from './phone';
import { saveBase64Media } from './uploads';

export interface WorkerCommand {
  type:
    | 'session.connect'
    | 'session.disconnect'
    | 'session.submit_code'
    | 'session.submit_password'
    | 'contacts.check'
    | 'message.send'
    | 'message.edit'
    | 'message.delete'
    | 'profile.get'
    | 'profile.update'
    | 'chats.sync'
    | 'chat.typing';
  accountId: string;
  workspaceId: string;
  payload?: Record<string, unknown>;
}

export interface WorkerEvent {
  type:
    | 'session.qr'
    | 'session.status'
    | 'contacts.check_result'
    | 'message.incoming'
    | 'message.ack'
    | 'profile.data'
    | 'profile.updated'
    | 'chats.synced'
    | 'message.status';
  channel: ChannelType;
  accountId: string;
  workspaceId: string;
  payload: Record<string, unknown>;
}

let ioInstance: SocketIOServer | null = null;

export function setSocketServer(io: SocketIOServer) {
  ioInstance = io;
}

export function emitToWorkspace(workspaceId: string, event: string, data: unknown) {
  if (ioInstance) {
    ioInstance.to(`workspace:${workspaceId}`).emit(event, data);
  }
}

export async function sendWorkerCommand(channel: ChannelType, command: WorkerCommand) {
  const topic = `worker:cmd:${channel}`;
  await redisPub.publish(topic, JSON.stringify(command));
}

type SingleCheckResult = { exists: boolean; externalId?: string; username?: string };
const pendingSingleChecks = new Map<string, Array<(res: SingleCheckResult) => void>>();

/**
 * Verifies if a single phone exists on the given messenger channel BEFORE creating a chat.
 * 1) Checks Redis cache (14d positive / 24h negative).
 * 2) If uncached, sends a single-phone `contacts.check` to the connected worker and awaits up to timeoutMs.
 * Returns null if the check times out (caller may proceed gracefully).
 */
export async function checkSinglePhoneOnChannel(opts: {
  workspaceId: string;
  accountId: string;
  channel: ChannelType;
  phone: string;
  timeoutMs?: number;
}): Promise<SingleCheckResult | null> {
  const { workspaceId, accountId, channel, phone, timeoutMs = 6500 } = opts;
  const cacheKey = `check:${channel}:${phone}`;
  try {
    const cached = await redis.get(cacheKey);
    if (cached) {
      return JSON.parse(cached) as SingleCheckResult;
    }
  } catch {
    // ignore cache error
  }

  const waiterKey = `${channel}:${phone}`;
  return new Promise<SingleCheckResult | null>((resolve) => {
    let settled = false;
    const finish = (res: SingleCheckResult | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const list = pendingSingleChecks.get(waiterKey);
      if (list) {
        const next = list.filter((fn) => fn !== onResult);
        if (next.length > 0) pendingSingleChecks.set(waiterKey, next);
        else pendingSingleChecks.delete(waiterKey);
      }
      resolve(res);
    };

    const onResult = (res: SingleCheckResult) => finish(res);
    const timer = setTimeout(() => finish(null), timeoutMs);

    const existing = pendingSingleChecks.get(waiterKey) || [];
    existing.push(onResult);
    pendingSingleChecks.set(waiterKey, existing);

    sendWorkerCommand(channel, {
      type: 'contacts.check',
      accountId,
      workspaceId,
      payload: { phones: [phone], batchSize: 1, cleanupContacts: false },
    }).catch(() => finish(null));
  });
}

export async function startWorkerBridge() {
  await redisSub.subscribe('worker:events');

  redisSub.on('message', async (channelName, rawMessage) => {
    if (channelName !== 'worker:events') return;
    try {
      const evt = JSON.parse(rawMessage) as WorkerEvent;
      await handleWorkerEvent(evt);
    } catch (err) {
      console.error('[worker-bridge] Failed to handle worker event:', err);
    }
  });

  console.log('[worker-bridge] Listening on Redis channel worker:events');
}

async function handleWorkerEvent(evt: WorkerEvent) {
  const { type, channel, accountId, workspaceId, payload } = evt;

  switch (type) {
    case 'session.qr': {
      const qr = String(payload.qr || '');
      const updated = await prisma.channelAccount.update({
        where: { id: accountId },
        data: { status: AccountStatus.QR_READY, lastQr: qr, lastError: null },
      });
      emitToWorkspace(workspaceId, 'account:updated', updated);
      break;
    }

    case 'session.status': {
      const status = payload.status as AccountStatus;
      const phone = payload.phone ? String(payload.phone) : undefined;
      const error = payload.error ? String(payload.error) : null;

      const updated = await prisma.channelAccount.update({
        where: { id: accountId },
        data: {
          status,
          ...(phone ? { phone: normalizePhone(phone) || phone } : {}),
          lastError: error,
          ...(status === AccountStatus.CONNECTED ? { lastQr: null } : {}),
        },
      });
      emitToWorkspace(workspaceId, 'account:updated', updated);

      if (status === AccountStatus.CONNECTED) {
        import('./resilience')
          .then(({ resetAccountReconnectBackoff, flushPendingOutboxForAccount }) => {
            resetAccountReconnectBackoff(accountId);
            setTimeout(() => {
              flushPendingOutboxForAccount(accountId).catch(() => {});
            }, 2000);
          })
          .catch(() => {});
      }
      break;
    }

    case 'contacts.check_result': {
      const results = (payload.results as Array<{
        phone: string;
        exists: boolean;
        externalId?: string;
        username?: string;
      }>) || [];

      for (const item of results) {
        const phone = normalizePhone(item.phone);
        if (!phone) continue;

        const data: Record<string, unknown> = { checkedAt: new Date() };
        if (channel === ChannelType.WHATSAPP) {
          data.hasWhatsApp = item.exists;
          if (item.externalId) data.waJid = item.externalId;
        } else if (channel === ChannelType.TELEGRAM) {
          data.hasTelegram = item.exists;
          if (item.externalId) data.tgUserId = item.externalId;
          if (item.username) data.tgUsername = item.username;
        } else if (channel === ChannelType.MAX) {
          data.hasMax = item.exists;
          if (item.externalId) data.maxUserId = item.externalId;
        }

        // Cache positive results for 14 days, negative results only for 24 hours
        const ttlSec = item.exists ? 60 * 60 * 24 * 14 : 60 * 60 * 24;
        await redis.set(
          `check:${channel}:${phone}`,
          JSON.stringify({ exists: item.exists, externalId: item.externalId, username: item.username }),
          'EX',
          ttlSec
        );

        const waiters = pendingSingleChecks.get(`${channel}:${phone}`);
        if (waiters && waiters.length > 0) {
          for (const fn of [...waiters]) {
            fn({ exists: item.exists, externalId: item.externalId, username: item.username });
          }
        }

        const updatedContact = await prisma.contact.updateMany({
          where: { workspaceId, phone },
          data,
        });

        if (updatedContact.count > 0) {
          const contact = await prisma.contact.findUnique({
            where: { workspaceId_phone: { workspaceId, phone } },
          });
          if (contact) {
            emitToWorkspace(workspaceId, 'contact:updated', contact);
          }
        }
      }
      break;
    }

    case 'message.incoming': {
      const rawPhone = String(payload.phone || '');
      const phone = normalizePhone(rawPhone) || rawPhone;
      const body = String(payload.body || '');
      const senderName = payload.senderName ? String(payload.senderName) : undefined;
      const externalId = payload.externalId ? String(payload.externalId) : undefined;
      const senderExternalId = payload.senderExternalId ? String(payload.senderExternalId) : undefined;
      const mediaBase64 = payload.mediaBase64 ? String(payload.mediaBase64) : undefined;
      const mediaName = payload.mediaName ? String(payload.mediaName) : undefined;
      const mediaMime = payload.mediaMime ? String(payload.mediaMime) : undefined;

      if (!phone || (!body && !mediaBase64)) return;

      let savedMedia: { url: string; mediaType: 'image' | 'document' } | null = null;
      if (mediaBase64) {
        try {
          const saved = await saveBase64Media(mediaBase64, mediaName, mediaMime);
          savedMedia = { url: saved.url, mediaType: saved.mediaType };
        } catch (err) {
          console.error('[worker-bridge] Failed to save incoming media:', err);
        }
      }

      const previewText = body || (savedMedia?.mediaType === 'image' ? '[Фото]' : `[Файл] ${mediaName || ''}`).trim();

      // Upsert contact
      const contact = await prisma.contact.upsert({
        where: { workspaceId_phone: { workspaceId, phone } },
        create: {
          workspaceId,
          phone,
          name: senderName,
          ...(channel === ChannelType.WHATSAPP ? { hasWhatsApp: true, waJid: senderExternalId } : {}),
          ...(channel === ChannelType.TELEGRAM ? { hasTelegram: true, tgUserId: senderExternalId } : {}),
          ...(channel === ChannelType.MAX ? { hasMax: true, maxUserId: senderExternalId } : {}),
        },
        update: {
          ...(senderName ? { name: senderName } : {}),
          ...(channel === ChannelType.WHATSAPP ? { hasWhatsApp: true, ...(senderExternalId ? { waJid: senderExternalId } : {}) } : {}),
          ...(channel === ChannelType.TELEGRAM ? { hasTelegram: true, ...(senderExternalId ? { tgUserId: senderExternalId } : {}) } : {}),
          ...(channel === ChannelType.MAX ? { hasMax: true, ...(senderExternalId ? { maxUserId: senderExternalId } : {}) } : {}),
        },
      });

      // Upsert conversation
      const conversation = await prisma.conversation.upsert({
        where: {
          workspaceId_contactId_channel_accountId: {
            workspaceId,
            contactId: contact.id,
            channel,
            accountId,
          },
        },
        create: {
          workspaceId,
          contactId: contact.id,
          accountId,
          channel,
          unreadCount: 1,
          lastMessage: previewText.slice(0, 200),
          lastMessageAt: new Date(),
          lastIncomingAt: new Date(),
          followUpCount: 0,
        },
        update: {
          unreadCount: { increment: 1 },
          lastMessage: previewText.slice(0, 200),
          lastMessageAt: new Date(),
          lastIncomingAt: new Date(),
          followUpCount: 0,
          status: 'OPEN',
        },
        include: {
          contact: true,
          account: { select: { id: true, label: true, channel: true, phone: true } },
        },
      });

      const message = await prisma.message.create({
        data: {
          conversationId: conversation.id,
          accountId,
          direction: MessageDirection.INCOMING,
          body,
          mediaUrl: savedMedia?.url,
          mediaType: savedMedia?.mediaType,
          mediaName,
          status: MessageStatus.DELIVERED,
          externalId,
        },
      });

      // Mark any sent campaign recipient for this contact as REPLIED
      const recentRecipients = await prisma.campaignRecipient.findMany({
        where: { contactId: contact.id, status: RecipientStatus.SENT },
      });
      for (const rec of recentRecipients) {
        await prisma.$transaction([
          prisma.campaignRecipient.update({
            where: { id: rec.id },
            data: { status: RecipientStatus.REPLIED },
          }),
          prisma.campaign.update({
            where: { id: rec.campaignId },
            data: { repliedCount: { increment: 1 } },
          }),
        ]);
      }

      emitToWorkspace(workspaceId, 'message:new', { conversation, message });

      // Anti-fraud emergency brake: detect MAX/TG/WA restriction notices and pause campaigns immediately
      const isRestrictionNotice =
        /ваш профиль временно ограничен|ограничения будут сняты|account is limited|temporarily restricted|временно ограничен/i.test(
          body
        );
      if (isRestrictionNotice) {
        console.warn(`[anti-fraud] Restriction notice detected on account ${accountId} (${channel})! Pausing campaigns.`);
        const pausedCampaigns = await prisma.campaign.findMany({
          where: { workspaceId, status: 'RUNNING' },
        });
        for (const camp of pausedCampaigns) {
          const updatedCamp = await prisma.campaign.update({
            where: { id: camp.id },
            data: { status: 'PAUSED' },
          });
          emitToWorkspace(workspaceId, 'campaign:updated', updatedCamp);
        }
        const flaggedAcc = await prisma.channelAccount.update({
          where: { id: accountId },
          data: {
            lastError: `Ограничение ${channel}: рассылки автоматически поставлены на паузу`,
          },
        });
        emitToWorkspace(workspaceId, 'account:updated', flaggedAcc);
        break;
      }

      // Trigger AI auto-reply in background if enabled for this workspace/channel/chat
      import('./ai')
        .then(({ triggerAutoReplyIfEnabled }) =>
          triggerAutoReplyIfEnabled(workspaceId, conversation.id, previewText)
        )
        .catch((err) => console.error('[worker-bridge] AI auto-reply hook error:', err));
      break;
    }

    case 'chats.synced': {
      const items = (payload.chats as Array<{
        phone: string;
        senderName?: string;
        senderExternalId?: string;
        lastMessage?: string;
        lastMessageAt?: string;
        direction?: 'INCOMING' | 'OUTGOING';
      }>) || [];

      for (const item of items) {
        const phone = normalizePhone(item.phone) || item.phone;
        if (!phone) continue;

        const contact = await prisma.contact.upsert({
          where: { workspaceId_phone: { workspaceId, phone } },
          create: {
            workspaceId,
            phone,
            name: item.senderName || undefined,
            ...(channel === ChannelType.WHATSAPP ? { hasWhatsApp: true, waJid: item.senderExternalId } : {}),
            ...(channel === ChannelType.TELEGRAM ? { hasTelegram: true, tgUserId: item.senderExternalId } : {}),
            ...(channel === ChannelType.MAX ? { hasMax: true, maxUserId: item.senderExternalId } : {}),
          },
          update: {
            ...(item.senderName ? { name: item.senderName } : {}),
            ...(channel === ChannelType.TELEGRAM && item.senderExternalId ? { hasTelegram: true, tgUserId: item.senderExternalId } : {}),
            ...(channel === ChannelType.MAX && item.senderExternalId ? { hasMax: true, maxUserId: item.senderExternalId } : {}),
          },
        });

        const msgDate = item.lastMessageAt ? new Date(item.lastMessageAt) : new Date();
        const conv = await prisma.conversation.upsert({
          where: {
            workspaceId_contactId_channel_accountId: {
              workspaceId,
              contactId: contact.id,
              channel,
              accountId,
            },
          },
          create: {
            workspaceId,
            contactId: contact.id,
            accountId,
            channel,
            lastMessage: (item.lastMessage || '').slice(0, 200),
            lastMessageAt: msgDate,
          },
          update: {},
        });

        // Add initial last message if conversation has zero messages
        if (item.lastMessage) {
          const existingCount = await prisma.message.count({ where: { conversationId: conv.id } });
          if (existingCount === 0) {
            await prisma.message.create({
              data: {
                conversationId: conv.id,
                accountId,
                direction: item.direction === 'OUTGOING' ? MessageDirection.OUTGOING : MessageDirection.INCOMING,
                body: item.lastMessage,
                status: MessageStatus.DELIVERED,
                createdAt: msgDate,
              },
            });
          }
        }
      }

      emitToWorkspace(workspaceId, 'conversations:synced', { channel, accountId, count: items.length });
      break;
    }

    case 'message.ack': {
      const messageId = payload.messageId ? String(payload.messageId) : undefined;
      const recipientId = payload.recipientId ? String(payload.recipientId) : undefined;
      const ok = Boolean(payload.ok);
      const externalId = payload.externalId ? String(payload.externalId) : undefined;
      const error = payload.error ? String(payload.error) : undefined;

      // Classify recipient-side unreachability vs account-side restrictions (anti-fraud)
      const errLower = (error || '').toLowerCase();
      const isAccountError =
        /flood|spam|banned|blocked|restricted|429|proxy|timeout|disconnect|reconnect|socket|network|econn/i.test(
          errLower
        );
      const isRecipientUnreachable =
        !ok &&
        !isAccountError &&
        /not registered|not found|not on whatsapp|privacy|hidden|phone_not_occupied|peer_id_invalid|user_privacy|user is deactivated|not exist|cannot find|не найден|скрыт|нет в whatsapp|нет в telegram|нет в max|не зарегистрирован|cannot write/i.test(
          errLower
        );

      let nextStatus: MessageStatus = ok ? MessageStatus.SENT : MessageStatus.FAILED;
      let nextError: string | null | undefined = ok ? null : error;

      if (!ok && error) {
        const { isTransientDisconnectError } = await import('./resilience');
        if (isTransientDisconnectError(error)) {
          const acc = await prisma.channelAccount.findUnique({
            where: { id: accountId },
            select: { autoReconnect: true },
          });
          if (acc?.autoReconnect) {
            nextStatus = MessageStatus.PENDING;
            nextError = 'Ожидает переподключения...';
          }
        }
      }

      // Passive channel availability learning (saves checker quota & avoids anti-fraud)
      if (messageId && (ok || isRecipientUnreachable)) {
        const msgWithContact = await prisma.message.findUnique({
          where: { id: messageId },
          select: {
            conversation: {
              select: { contactId: true, contact: { select: { phone: true } } },
            },
          },
        });
        const cId = msgWithContact?.conversation?.contactId;
        const cPhone = msgWithContact?.conversation?.contact?.phone;
        if (cId) {
          const flagVal = ok ? true : false;
          const flagData =
            channel === ChannelType.WHATSAPP
              ? { hasWhatsApp: flagVal }
              : channel === ChannelType.TELEGRAM
                ? { hasTelegram: flagVal }
                : { hasMax: flagVal };
          await prisma.contact
            .update({ where: { id: cId }, data: { ...flagData, checkedAt: new Date() } })
            .catch(() => {});
          if (cPhone) {
            await redis
              .set(
                `check:${channel}:${cPhone}`,
                JSON.stringify({ exists: flagVal }),
                'EX',
                flagVal ? 60 * 60 * 24 * 14 : 60 * 60 * 24
              )
              .catch(() => {});
          }
        }
      }

      // Anti-fraud shield: detect PeerFlood / FloodWait / spam / ban / dead proxy errors
      if (!ok && error) {
        const isSevereBan =
          /peer_?flood|spam|restricted|banned|deactivated|logged\s*out|account.*blocked/i.test(error);
        const isFloodOrProxy =
          /flood_?wait|too many requests|proxy.*407|socks5.*auth|401/i.test(error);
        if (isSevereBan || isFloodOrProxy) {
          const { quarantineAccount } = await import('./campaign-queue');
          const hours = isSevereBan ? 24 : 1;
          await quarantineAccount(accountId, error, hours).catch(() => {});
          await prisma.channelAccount
            .update({
              where: { id: accountId },
              data: {
                lastError: `[Карантин ${hours}ч] ${error.slice(0, 240)}`,
                ...(isSevereBan || /proxy.*407|socks5.*auth/i.test(error)
                  ? { status: AccountStatus.ERROR }
                  : {}),
              },
            })
            .catch(() => {});
          console.warn(
            `[anti-ban] Quarantined account ${accountId} for ${hours}h due to: ${error.slice(0, 120)}`
          );
        }
      }

      // Automatic cascade fallback for campaigns (deletes empty failed chat & tries next channel)
      let campaignChatCleanedUp = false;
      if (!ok && recipientId && nextStatus === MessageStatus.FAILED) {
        const { fallbackCampaignRecipient } = await import('./campaign-queue');
        const fellBack = await fallbackCampaignRecipient({
          workspaceId,
          recipientId,
          failedMessageId: messageId,
          failedAccountId: accountId,
          failedChannel: channel,
        });
        if (fellBack) {
          break;
        }

        // No fallback channels left: still delete the empty failed campaign chat so inbox stays clean
        if (messageId) {
          const failedMsg = await prisma.message.findUnique({
            where: { id: messageId },
            select: { id: true, conversationId: true },
          });
          if (failedMsg) {
            await prisma.message.delete({ where: { id: failedMsg.id } }).catch(() => {});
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
            campaignChatCleanedUp = true;
          }
        }
      }

      if (messageId && !campaignChatCleanedUp) {
        const updatedMsg = await prisma.message.update({
          where: { id: messageId },
          data: {
            status: nextStatus,
            ...(externalId ? { externalId } : {}),
            ...(nextError !== undefined ? { error: nextError } : {}),
          },
        });
        emitToWorkspace(workspaceId, 'message:updated', updatedMsg);
      }

      if (recipientId) {
        const rec = await prisma.campaignRecipient.findUnique({ where: { id: recipientId } });
        if (rec) {
          await prisma.$transaction([
            prisma.campaignRecipient.update({
              where: { id: recipientId },
              data: {
                status: ok ? RecipientStatus.SENT : RecipientStatus.FAILED,
                sentAt: ok ? new Date() : undefined,
                error: ok ? null : error || 'Send failed',
              },
            }),
            prisma.campaign.update({
              where: { id: rec.campaignId },
              data: ok ? { sentCount: { increment: 1 } } : { failedCount: { increment: 1 } },
            }),
          ]);
          const updatedCampaign = await prisma.campaign.findUnique({ where: { id: rec.campaignId } });
          if (updatedCampaign) {
            emitToWorkspace(workspaceId, 'campaign:updated', updatedCampaign);
          }
        }
      }
      break;
    }

    case 'profile.data': {
      emitToWorkspace(workspaceId, 'account:profile_data', {
        accountId,
        firstName: payload.firstName ? String(payload.firstName) : '',
        lastName: payload.lastName ? String(payload.lastName) : '',
        bio: payload.bio ? String(payload.bio) : '',
        username: payload.username ? String(payload.username) : '',
        avatarUrl: payload.avatarUrl ? String(payload.avatarUrl) : '',
        error: payload.error ? String(payload.error) : null,
      });
      break;
    }

    case 'profile.updated': {
      emitToWorkspace(workspaceId, 'account:profile_result', {
        accountId,
        ok: Boolean(payload.ok),
        error: payload.error ? String(payload.error) : null,
      });
      break;
    }

    case 'message.status': {
      const nextStatusRaw = String(payload.status || '').toUpperCase();
      if (nextStatusRaw !== 'DELIVERED' && nextStatusRaw !== 'READ') return;
      const nextStatus = nextStatusRaw === 'READ' ? MessageStatus.READ : MessageStatus.DELIVERED;
      const externalIds = Array.isArray(payload.externalIds)
        ? payload.externalIds.map((x) => String(x)).filter(Boolean)
        : [];
      const senderExternalId = payload.senderExternalId ? String(payload.senderExternalId) : '';

      const allowedPrev: MessageStatus[] =
        nextStatus === MessageStatus.READ
          ? [MessageStatus.PENDING, MessageStatus.SENT, MessageStatus.DELIVERED]
          : [MessageStatus.PENDING, MessageStatus.SENT];

      if (externalIds.length > 0) {
        const targets = await prisma.message.findMany({
          where: {
            accountId,
            direction: MessageDirection.OUTGOING,
            externalId: { in: externalIds },
            status: { in: allowedPrev },
          },
          select: { id: true },
        });
        if (targets.length > 0) {
          await prisma.message.updateMany({
            where: { id: { in: targets.map((t) => t.id) } },
            data: { status: nextStatus },
          });
          emitToWorkspace(workspaceId, 'message:status', {
            ids: targets.map((t) => t.id),
            status: nextStatus,
          });
        }
      } else if (senderExternalId) {
        const contact = await prisma.contact.findFirst({
          where: {
            workspaceId,
            OR: [
              { waJid: senderExternalId },
              { tgUserId: senderExternalId },
              { maxUserId: senderExternalId },
            ],
          },
          select: { id: true },
        });
        if (contact) {
          const conv = await prisma.conversation.findFirst({
            where: { workspaceId, contactId: contact.id, accountId, channel },
            select: { id: true },
          });
          if (conv) {
            await prisma.message.updateMany({
              where: {
                conversationId: conv.id,
                direction: MessageDirection.OUTGOING,
                status: { in: allowedPrev },
              },
              data: { status: nextStatus },
            });
            emitToWorkspace(workspaceId, 'message:status', {
              conversationId: conv.id,
              status: nextStatus,
            });
          }
        }
      }
      break;
    }
  }
}
