import { prisma } from './prisma';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

async function tgApi(botToken: string, method: string, body?: Record<string, unknown>) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      signal: controller.signal,
    });
    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      result?: unknown;
      description?: string;
    };
    if (!res.ok || !data.ok) {
      throw new Error(data.description || `Telegram API HTTP ${res.status}`);
    }
    return data.result;
  } finally {
    clearTimeout(timeout);
  }
}

export async function testTelegramManagerBot(botToken: string, chatId: string) {
  const result = (await tgApi(botToken.trim(), 'sendMessage', {
    chat_id: chatId.trim(),
    parse_mode: 'HTML',
    text:
      '✅ <b>DashChat AI подключён!</b>\n' +
      'Сюда будут приходить запросы на уточнение от AI-ассистента.\n' +
      'Просто ответьте (<i>Reply</i>) на сообщение бота — и AI сразу напишет клиенту.',
  })) as { message_id?: number };
  return { ok: true, messageId: result?.message_id };
}

export async function notifyManagerTelegramEscalation(params: {
  botToken?: string | null;
  chatId?: string | null;
  escalationId: string;
  contactName?: string | null;
  contactPhone: string;
  channel: string;
  clientMessage: string;
  questionForManager: string;
  aiMemory?: string[];
}) {
  const token = params.botToken?.trim();
  const chatId = params.chatId?.trim();
  if (!token || !chatId) return;

  const clientLabel = params.contactName
    ? `${escapeHtml(params.contactName)} (${escapeHtml(params.contactPhone)})`
    : escapeHtml(params.contactPhone);

  const memoryBlock =
    params.aiMemory && params.aiMemory.length > 0
      ? `\n🧠 <b>Память:</b> ${escapeHtml(params.aiMemory.slice(0, 5).join('; '))}`
      : '';

  const text =
    `🔔 <b>Уточнение от AI-ассистента</b>\n` +
    `👤 <b>Клиент:</b> ${clientLabel} [${escapeHtml(params.channel)}]` +
    memoryBlock +
    `\n\n💬 <b>Клиент написал:</b>\n«${escapeHtml(params.clientMessage.slice(0, 500))}»` +
    `\n\n❓ <b>Вопрос AI менеджеру:</b>\n<b>${escapeHtml(params.questionForManager)}</b>` +
    `\n\n<i>↩️ Ответьте (Reply) на это сообщение, и AI сама красиво ответит клиенту!</i>`;

  try {
    const sent = (await tgApi(token, 'sendMessage', {
      chat_id: chatId,
      parse_mode: 'HTML',
      text,
    })) as { message_id?: number };

    if (sent?.message_id) {
      await prisma.aiEscalation.update({
        where: { id: params.escalationId },
        data: { tgMessageId: String(sent.message_id) },
      });
    }
  } catch (err) {
    console.error('[tg-manager-bot] Failed to send escalation notification:', err);
  }
}

const botOffsets = new Map<string, number>();

export function startTelegramManagerBotPoller(
  onResolveEscalation: (workspaceId: string, escalationId: string, managerAnswer: string) => Promise<{ aiFinalReply?: string | null }>
) {
  let polling = false;

  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      const configured = await prisma.aiSettings.findMany({
        where: {
          tgNotifyBotToken: { not: null },
          tgNotifyChatId: { not: null },
        },
        select: {
          workspaceId: true,
          tgNotifyBotToken: true,
          tgNotifyChatId: true,
        },
      });

      // Group workspaces by botToken so we never poll the same token twice concurrently
      const byToken = new Map<string, Array<{ workspaceId: string; chatId: string }>>();
      for (const row of configured) {
        const token = row.tgNotifyBotToken?.trim();
        const chatId = row.tgNotifyChatId?.trim();
        if (!token || !chatId) continue;
        const list = byToken.get(token) || [];
        list.push({ workspaceId: row.workspaceId, chatId });
        byToken.set(token, list);
      }

      for (const [token, entries] of byToken.entries()) {
        try {
          const offset = botOffsets.get(token) || 0;
          const updates = (await tgApi(token, 'getUpdates', {
            offset,
            timeout: 0,
            limit: 20,
            allowed_updates: ['message'],
          })) as Array<{
            update_id: number;
            message?: {
              message_id: number;
              chat?: { id: number };
              text?: string;
              reply_to_message?: { message_id: number };
            };
          }>;

          if (!Array.isArray(updates) || updates.length === 0) continue;

          let maxId = offset;
          for (const upd of updates) {
            if (upd.update_id >= maxId) maxId = upd.update_id + 1;

            const msg = upd.message;
            const replyToId = msg?.reply_to_message?.message_id;
            const answerText = msg?.text?.trim();
            const chatId = msg?.chat?.id ? String(msg.chat.id) : '';
            if (!replyToId || !answerText || !chatId) continue;

            const matchingWorkspaces = entries
              .filter((e) => e.chatId === chatId)
              .map((e) => e.workspaceId);
            if (matchingWorkspaces.length === 0) continue;

            const escalation = await prisma.aiEscalation.findFirst({
              where: {
                workspaceId: { in: matchingWorkspaces },
                tgMessageId: String(replyToId),
                status: 'PENDING',
              },
            });
            if (!escalation) continue;

            try {
              const resolved = await onResolveEscalation(
                escalation.workspaceId,
                escalation.id,
                answerText
              );
              await tgApi(token, 'sendMessage', {
                chat_id: chatId,
                reply_to_message_id: msg.message_id,
                parse_mode: 'HTML',
                text: `✅ <b>Принято!</b> AI отправляет клиенту:\n\n<i>${escapeHtml(
                  (resolved.aiFinalReply || '').slice(0, 800)
                )}</i>`,
              });
            } catch (err) {
              await tgApi(token, 'sendMessage', {
                chat_id: chatId,
                reply_to_message_id: msg.message_id,
                text: `⚠️ Не удалось отправить ответ клиенту: ${
                  err instanceof Error ? err.message : 'ошибка'
                }`,
              }).catch(() => {});
            }
          }

          botOffsets.set(token, maxId);
        } catch (err) {
          // Avoid log spam if token is invalid
          console.error('[tg-manager-bot] Poll error:', err instanceof Error ? err.message : err);
        }
      }
    } finally {
      polling = false;
    }
  };

  setInterval(() => {
    tick().catch(() => {});
  }, 4000);
  console.log('[tg-manager-bot] Manager Telegram poller started');
}
