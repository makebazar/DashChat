import { prisma } from './prisma';

const MAX_API_BASE = 'https://platform-api.max.ru';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function getPlatformMaxBotToken(): string {
  return (process.env.MAX_ESCALATION_BOT_TOKEN || '').trim();
}

let cachedMaxBotInfo: { userId: number; username: string; name: string } | null = null;

async function maxApi<T = unknown>(
  token: string,
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`${MAX_API_BASE}${path}`, {
      method,
      headers: {
        Authorization: token,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    const text = await res.text();
    let data: unknown = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { raw: text };
    }
    if (!res.ok) {
      const errMsg =
        typeof data === 'object' && data && 'message' in data
          ? String((data as { message?: string }).message)
          : `MAX Bot API HTTP ${res.status}`;
      throw new Error(errMsg);
    }
    return data as T;
  } finally {
    clearTimeout(timeout);
  }
}

export async function getPlatformMaxBotInfo(): Promise<{
  enabled: boolean;
  userId: number;
  username: string;
  name: string;
}> {
  const token = getPlatformMaxBotToken();
  if (!token) {
    return { enabled: false, userId: 0, username: '', name: '' };
  }
  if (cachedMaxBotInfo) {
    return { enabled: true, ...cachedMaxBotInfo };
  }
  const envUsername = (process.env.MAX_ESCALATION_BOT_USERNAME || '').trim().replace(/^@/, '');
  try {
    const me = await maxApi<{ user_id?: number; username?: string; name?: string; first_name?: string }>(
      token,
      'GET',
      '/me'
    );
    cachedMaxBotInfo = {
      userId: Number(me?.user_id || 0),
      username: me?.username || envUsername,
      name: me?.name || me?.first_name || 'Dash Admin',
    };
    return { enabled: true, ...cachedMaxBotInfo };
  } catch (err) {
    console.error('[max-manager-bot] /me failed:', err instanceof Error ? err.message : err);
    return { enabled: true, userId: 0, username: envUsername, name: 'Dash Admin' };
  }
}

async function sendMaxMessage(
  token: string,
  chatId: string,
  text: string,
  options?: { replyToMid?: string; format?: 'html' | 'markdown' }
): Promise<string | null> {
  const payload: Record<string, unknown> = {
    text,
    ...(options?.format ? { format: options.format } : {}),
    ...(options?.replyToMid
      ? { link: { type: 'reply', mid: options.replyToMid } }
      : {}),
  };
  const res = await maxApi<{ message?: { body?: { mid?: string } } }>(
    token,
    'POST',
    `/messages?chat_id=${encodeURIComponent(chatId)}`,
    payload
  );
  return res?.message?.body?.mid || null;
}

export async function testMaxManagerBot(chatId: string) {
  const token = getPlatformMaxBotToken();
  if (!token) {
    throw new Error('Токен MAX-бота (MAX_ESCALATION_BOT_TOKEN) не задан');
  }
  const mid = await sendMaxMessage(
    token,
    chatId.trim(),
    '✅ <b>DashChat AI подключён!</b>\n' +
      'Сюда будут приходить запросы на уточнение от AI-ассистента.\n' +
      'Просто ответьте (<i>Reply</i>) на сообщение бота — и AI сразу напишет гостю.',
    { format: 'html' }
  );
  return { ok: true, messageId: mid };
}

export async function notifyManagerMaxEscalation(params: {
  chatId?: string | null;
  escalationId: string;
  contactName?: string | null;
  contactPhone: string;
  channel: string;
  clientMessage: string;
  questionForManager: string;
  aiMemory?: string[];
}) {
  const token = getPlatformMaxBotToken();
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
    `👤 <b>Гость:</b> ${clientLabel} [${escapeHtml(params.channel)}]` +
    memoryBlock +
    `\n\n💬 <b>Гость написал:</b>\n«${escapeHtml(params.clientMessage.slice(0, 500))}»` +
    `\n\n❓ <b>Вопрос AI админу:</b>\n<b>${escapeHtml(params.questionForManager)}</b>` +
    `\n\n<i>↩️ Ответьте (Reply) на это сообщение, и AI сама красиво напишет гостю!</i>`;

  try {
    const mid = await sendMaxMessage(token, chatId, text, { format: 'html' });
    if (mid) {
      await prisma.aiEscalation.update({
        where: { id: params.escalationId },
        data: { maxMessageId: mid },
      });
    }
  } catch (err) {
    console.error('[max-manager-bot] Failed to send escalation notification:', err);
  }
}

function extractLinkCode(text: string): string | null {
  const trimmed = text.trim();
  const m =
    trimmed.match(/^\/link(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9]{4,16})/i) ||
    trimmed.match(/^\/start(?:@[A-Za-z0-9_]+)?\s+(?:link_)?([A-Za-z0-9]{4,16})/i) ||
    trimmed.match(/^link_([A-Za-z0-9]{4,16})$/i);
  return m ? m[1].toUpperCase() : null;
}

async function resolveMaxChatTitle(
  token: string,
  chatId: string,
  fallbackName?: string
): Promise<string> {
  try {
    const chat = await maxApi<{ title?: string; type?: string }>(
      token,
      'GET',
      `/chats/${encodeURIComponent(chatId)}`
    );
    if (chat?.title?.trim()) return chat.title.trim();
  } catch {
    // Ignore — DMs often don't have a group title
  }
  return fallbackName?.trim() || `MAX чат ${chatId}`;
}

interface MaxUpdate {
  update_type?: string;
  chat_id?: number;
  payload?: string;
  user?: { user_id?: number; name?: string; first_name?: string; last_name?: string; username?: string };
  message?: {
    sender?: { user_id?: number; is_bot?: boolean; name?: string; first_name?: string; last_name?: string; username?: string };
    recipient?: { chat_id?: number; chat_type?: string; user_id?: number };
    body?: { mid?: string; text?: string };
    link?: { type?: string; mid?: string; message?: { mid?: string; text?: string } };
  };
}

export function startMaxManagerBotPoller(
  onResolveEscalation: (
    workspaceId: string,
    escalationId: string,
    managerAnswer: string
  ) => Promise<{ aiFinalReply?: string | null }>
) {
  const token = getPlatformMaxBotToken();
  if (!token) {
    console.log('[max-manager-bot] MAX_ESCALATION_BOT_TOKEN not set, poller disabled');
    return;
  }

  let polling = false;
  let marker: number | null = null;
  let botUserId = 0;

  getPlatformMaxBotInfo()
    .then((info) => {
      botUserId = info.userId;
    })
    .catch(() => {});

  const handleLinkCode = async (
    code: string,
    chatId: string,
    fallbackName?: string,
    replyToMid?: string
  ) => {
    const now = new Date();
    const matched = await prisma.aiSettings.findFirst({
      where: {
        notifyLinkCode: code,
        notifyLinkCodeExpiresAt: { gt: now },
      },
      include: { workspace: { select: { name: true } } },
    });

    if (!matched) {
      await sendMaxMessage(
        token,
        chatId,
        '❌ Код привязки не найден или истёк. Сгенерируйте новый код в DashAdmin → Маркетинг → Настройки AI.',
        { replyToMid }
      ).catch(() => {});
      return;
    }

    const chatTitle = await resolveMaxChatTitle(token, chatId, fallbackName);
    await prisma.aiSettings.update({
      where: { id: matched.id },
      data: {
        maxNotifyChatId: chatId,
        maxNotifyChatTitle: chatTitle,
      },
    });

    const clubTitle = matched.companyName || matched.workspace.name || 'клуба';
    await sendMaxMessage(
      token,
      chatId,
      `✅ <b>Чат привязан к клубу «${escapeHtml(clubTitle)}»!</b>\n\n` +
        `Сюда будут приходить уточнения от AI-ассистента (свободные ПК, бронь и т.д.).\n` +
        `Просто ответьте (<i>Reply</i>) на вопрос бота — и AI сразу напишет гостю.`,
      { format: 'html', replyToMid }
    ).catch(() => {});
  };

  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      const qs = new URLSearchParams({ timeout: '0', limit: '50' });
      if (marker !== null) qs.set('marker', String(marker));

      const data = await maxApi<{ updates?: MaxUpdate[]; marker?: number }>(
        token,
        'GET',
        `/updates?${qs.toString()}`
      );
      if (typeof data?.marker === 'number') {
        marker = data.marker;
      }

      const updates = Array.isArray(data?.updates) ? data.updates : [];
      if (updates.length === 0) return;

      for (const upd of updates) {
        try {
          if (upd.update_type === 'bot_started') {
            const chatId = upd.chat_id ? String(upd.chat_id) : '';
            const code = upd.payload ? extractLinkCode(upd.payload) : null;
            if (chatId && code) {
              const userName =
                upd.user?.name ||
                [upd.user?.first_name, upd.user?.last_name].filter(Boolean).join(' ') ||
                upd.user?.username ||
                '';
              await handleLinkCode(code, chatId, userName);
            }
            continue;
          }

          if (upd.update_type !== 'message_created' || !upd.message) continue;

          const msg = upd.message;
          if (msg.sender?.is_bot || (botUserId && msg.sender?.user_id === botUserId)) {
            continue;
          }

          const chatId = msg.recipient?.chat_id ? String(msg.recipient.chat_id) : '';
          const text = msg.body?.text?.trim() || '';
          const msgMid = msg.body?.mid;
          if (!chatId || !text) continue;

          // 1. Check for club linking command (/link CODE or /start link_CODE)
          const linkCode = extractLinkCode(text);
          if (linkCode) {
            const senderName =
              msg.sender?.name ||
              [msg.sender?.first_name, msg.sender?.last_name].filter(Boolean).join(' ') ||
              msg.sender?.username ||
              '';
            await handleLinkCode(linkCode, chatId, senderName, msgMid);
            continue;
          }

          // 2. Check for Reply to an escalation message
          if (msg.link?.type !== 'reply') continue;
          const replyToMid = msg.link?.message?.mid || msg.link?.mid;
          if (!replyToMid) continue;

          const linkedSettings = await prisma.aiSettings.findMany({
            where: { maxNotifyChatId: chatId },
            select: { workspaceId: true },
          });
          if (linkedSettings.length === 0) continue;

          const escalation = await prisma.aiEscalation.findFirst({
            where: {
              workspaceId: { in: linkedSettings.map((s) => s.workspaceId) },
              maxMessageId: String(replyToMid),
              status: 'PENDING',
            },
          });
          if (!escalation) continue;

          try {
            const resolved = await onResolveEscalation(
              escalation.workspaceId,
              escalation.id,
              text
            );
            await sendMaxMessage(
              token,
              chatId,
              `✅ <b>Принято!</b> AI отправляет гостю:\n\n<i>${escapeHtml(
                (resolved.aiFinalReply || '').slice(0, 800)
              )}</i>`,
              { format: 'html', replyToMid: msgMid }
            );
          } catch (err) {
            await sendMaxMessage(
              token,
              chatId,
              `⚠️ Не удалось отправить ответ гостю: ${
                err instanceof Error ? err.message : 'ошибка'
              }`,
              { replyToMid: msgMid }
            ).catch(() => {});
          }
        } catch (err) {
          console.error('[max-manager-bot] Update handler error:', err);
        }
      }
    } catch (err) {
      console.error('[max-manager-bot] Poll error:', err instanceof Error ? err.message : err);
    } finally {
      polling = false;
    }
  };

  setInterval(() => {
    tick().catch(() => {});
  }, 4000);
  console.log('[max-manager-bot] Manager MAX poller started');
}
