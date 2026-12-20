import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { prisma } from './prisma';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function getPlatformTgBotToken(): string {
  return (process.env.TG_ESCALATION_BOT_TOKEN || '').trim();
}

let cachedTgBotInfo: { username: string; firstName: string } | null = null;

function tgPostViaHttpProxy(
  proxyRaw: string,
  botToken: string,
  method: string,
  payloadStr: string,
  timeoutMs = 15000
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const proxyUrl = new URL(proxyRaw);
    const headers: Record<string, string> = { Host: 'api.telegram.org:443' };
    if (proxyUrl.username || proxyUrl.password) {
      headers['Proxy-Authorization'] =
        'Basic ' +
        Buffer.from(
          `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
        ).toString('base64');
    }

    let settled = false;
    const finish = (err: Error | null, res?: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(res!);
    };

    const connectReq = http.request({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port || 8080),
      method: 'CONNECT',
      path: 'api.telegram.org:443',
      headers,
    });

    const timer = setTimeout(() => {
      connectReq.destroy();
      finish(new Error('Telegram proxy timeout'));
    }, timeoutMs);

    connectReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return finish(new Error(`Proxy CONNECT HTTP ${res.statusCode}`));
      }
      const tlsSock = tls.connect({ socket, servername: 'api.telegram.org' });
      const buf = Buffer.from(payloadStr, 'utf8');
      const req = https.request(
        {
          host: 'api.telegram.org',
          path: `/bot${botToken}/${method}`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': buf.length,
          },
          createConnection: () => tlsSock,
        },
        (resp) => {
          let data = '';
          resp.on('data', (chunk) => {
            data += chunk;
          });
          resp.on('end', () => finish(null, { status: resp.statusCode || 500, body: data }));
        }
      );
      req.on('error', (err) => finish(err));
      req.write(buf);
      req.end();
    });

    connectReq.on('error', (err) => finish(err));
    connectReq.end();
  });
}

async function tgApi(botToken: string, method: string, body?: Record<string, unknown>) {
  const payloadStr = JSON.stringify(body || {});
  const proxyRaw = (process.env.TG_BOT_PROXY_URL || '').trim();

  if (proxyRaw && /^https?:\/\//i.test(proxyRaw)) {
    const res = await tgPostViaHttpProxy(proxyRaw, botToken, method, payloadStr, 15000);
    let data: { ok?: boolean; result?: unknown; description?: string } = {};
    try {
      data = JSON.parse(res.body);
    } catch {}
    if (res.status < 200 || res.status >= 300 || !data.ok) {
      throw new Error(data.description || `Telegram API HTTP ${res.status}`);
    }
    return data.result;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payloadStr,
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

export async function getPlatformTgBotInfo(): Promise<{
  enabled: boolean;
  username: string;
  firstName: string;
}> {
  const token = getPlatformTgBotToken();
  if (!token) {
    return { enabled: false, username: '', firstName: '' };
  }
  if (cachedTgBotInfo) {
    return { enabled: true, ...cachedTgBotInfo };
  }
  const envUsername = (process.env.TG_ESCALATION_BOT_USERNAME || '').trim().replace(/^@/, '');
  try {
    const me = (await tgApi(token, 'getMe')) as { username?: string; first_name?: string };
    cachedTgBotInfo = {
      username: me?.username || envUsername,
      firstName: me?.first_name || 'DashChat',
    };
    return { enabled: true, ...cachedTgBotInfo };
  } catch (err) {
    console.error('[tg-manager-bot] getMe failed:', err instanceof Error ? err.message : err);
    return { enabled: true, username: envUsername, firstName: 'DashChat' };
  }
}

export function parseTgChatTarget(raw: string): { chatId: string; threadId?: number } {
  const trimmed = String(raw || '').trim();
  const colonIdx = trimmed.lastIndexOf(':');
  if (colonIdx > 0) {
    const base = trimmed.slice(0, colonIdx).trim();
    const tid = Number(trimmed.slice(colonIdx + 1).trim());
    if (base && Number.isInteger(tid) && tid > 0) {
      return { chatId: base, threadId: tid };
    }
  }
  return { chatId: trimmed };
}

export async function testTelegramManagerBot(botToken: string, chatId: string) {
  const resolvedToken = (botToken || '').trim() || getPlatformTgBotToken();
  if (!resolvedToken) {
    throw new Error('Токен Telegram-бота не задан');
  }
  const target = parseTgChatTarget(chatId);
  const result = (await tgApi(resolvedToken, 'sendMessage', {
    chat_id: target.chatId,
    ...(target.threadId ? { message_thread_id: target.threadId } : {}),
    parse_mode: 'HTML',
    text:
      '✅ <b>DashChat AI подключён!</b>\n' +
      'Сюда будут приходить запросы на уточнение от AI-ассистента.\n' +
      'Просто ответьте (<i>Reply</i>) на сообщение бота — и AI сразу напишет гостю.',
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
  const token = (params.botToken || '').trim() || getPlatformTgBotToken();
  const rawChatId = params.chatId?.trim();
  if (!token || !rawChatId) return;
  const target = parseTgChatTarget(rawChatId);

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
    const sent = (await tgApi(token, 'sendMessage', {
      chat_id: target.chatId,
      ...(target.threadId ? { message_thread_id: target.threadId } : {}),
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

function extractLinkCodeFromText(text: string): string | null {
  const trimmed = text.trim();
  // Matches: /link CODE, /link@bot CODE, /start link_CODE, /start@bot link_CODE, /start CODE
  const m =
    trimmed.match(/^\/link(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9]{4,16})/i) ||
    trimmed.match(/^\/start(?:@[A-Za-z0-9_]+)?\s+(?:link_)?([A-Za-z0-9]{4,16})/i);
  return m ? m[1].toUpperCase() : null;
}

const botOffsets = new Map<string, number>();

export function startTelegramManagerBotPoller(
  onResolveEscalation: (
    workspaceId: string,
    escalationId: string,
    managerAnswer: string
  ) => Promise<{ aiFinalReply?: string | null }>
) {
  let polling = false;
  const platformToken = getPlatformTgBotToken();
  if (platformToken) {
    getPlatformTgBotInfo().catch(() => {});
  }

  const tick = async () => {
    if (polling) return;
    polling = true;
    try {
      const configured = await prisma.aiSettings.findMany({
        where: {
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
      if (platformToken) {
        byToken.set(platformToken, []);
      }

      for (const row of configured) {
        const token = row.tgNotifyBotToken?.trim() || platformToken;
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
            limit: 30,
            allowed_updates: ['message'],
          })) as Array<{
            update_id: number;
            message?: {
              message_id: number;
              message_thread_id?: number;
              is_topic_message?: boolean;
              chat?: { id: number; type?: string; title?: string; first_name?: string; last_name?: string; username?: string };
              from?: { first_name?: string; last_name?: string; username?: string };
              text?: string;
              reply_to_message?: { message_id: number };
            };
          }>;

          if (!Array.isArray(updates) || updates.length === 0) continue;

          let maxId = offset;
          for (const upd of updates) {
            if (upd.update_id >= maxId) maxId = upd.update_id + 1;

            const msg = upd.message;
            const text = msg?.text?.trim() || '';
            const chatId = msg?.chat?.id ? String(msg.chat.id) : '';
            const threadId =
              msg?.is_topic_message && typeof msg.message_thread_id === 'number' && msg.message_thread_id > 0
                ? msg.message_thread_id
                : undefined;
            if (!text || !chatId) continue;

            // 1. Check for one-time club linking command (/link CODE or /start link_CODE)
            const linkCode = extractLinkCodeFromText(text);
            if (linkCode) {
              const now = new Date();
              const matched = await prisma.aiSettings.findFirst({
                where: {
                  notifyLinkCode: linkCode,
                  notifyLinkCodeExpiresAt: { gt: now },
                },
                include: { workspace: { select: { name: true } } },
              });

              if (!matched) {
                await tgApi(token, 'sendMessage', {
                  chat_id: chatId,
                  ...(threadId ? { message_thread_id: threadId } : {}),
                  reply_to_message_id: msg?.message_id,
                  text: '❌ Код привязки не найден или истёк. Сгенерируйте новый код в DashAdmin → Маркетинг → Настройки AI.',
                }).catch(() => {});
                continue;
              }

              const baseTitle =
                msg?.chat?.title ||
                [msg?.chat?.first_name, msg?.chat?.last_name].filter(Boolean).join(' ') ||
                (msg?.chat?.username ? `@${msg.chat.username}` : `Chat ${chatId}`);
              const storedChatId = threadId ? `${chatId}:${threadId}` : chatId;
              const chatTitle = threadId ? `${baseTitle} (тема #${threadId})` : baseTitle;

              await prisma.aiSettings.update({
                where: { id: matched.id },
                data: {
                  tgNotifyChatId: storedChatId,
                  tgNotifyChatTitle: chatTitle,
                  ...(token === platformToken ? { tgNotifyBotToken: null } : {}),
                },
              });

              const clubTitle = matched.companyName || matched.workspace.name || 'клуба';
              await tgApi(token, 'sendMessage', {
                chat_id: chatId,
                ...(threadId ? { message_thread_id: threadId } : {}),
                reply_to_message_id: msg?.message_id,
                parse_mode: 'HTML',
                text:
                  `✅ <b>${threadId ? 'Эта тема привязана' : 'Чат привязан'} к клубу «${escapeHtml(clubTitle)}»!</b>\n\n` +
                  `Сюда будут приходить уточнения от AI-ассистента (свободные ПК, бронь и т.д.).\n` +
                  `Просто ответьте (<i>Reply</i>) на вопрос бота — и AI сразу напишет гостю.`,
              }).catch(() => {});
              continue;
            }

            // 2. Check for Reply to an escalation message
            const replyToId = msg?.reply_to_message?.message_id;
            if (!replyToId) continue;

            const matchingWorkspaces = entries
              .filter((e) => parseTgChatTarget(e.chatId).chatId === chatId)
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
                text
              );
              await tgApi(token, 'sendMessage', {
                chat_id: chatId,
                ...(threadId ? { message_thread_id: threadId } : {}),
                reply_to_message_id: msg?.message_id,
                parse_mode: 'HTML',
                text: `✅ <b>Принято!</b> AI отправляет гостю:\n\n<i>${escapeHtml(
                  (resolved.aiFinalReply || '').slice(0, 800)
                )}</i>`,
              });
            } catch (err) {
              await tgApi(token, 'sendMessage', {
                chat_id: chatId,
                ...(threadId ? { message_thread_id: threadId } : {}),
                reply_to_message_id: msg?.message_id,
                text: `⚠️ Не удалось отправить ответ гостю: ${
                  err instanceof Error ? err.message : 'ошибка'
                }`,
              }).catch(() => {});
            }
          }

          botOffsets.set(token, maxId);
        } catch (err) {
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
