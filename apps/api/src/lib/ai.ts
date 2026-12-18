import fs from 'node:fs/promises';
import path from 'node:path';
import { AiSettings, MessageDirection, MessageStatus } from '@prisma/client';
import { prisma } from './prisma';
import { getUploadFilePath } from './uploads';
import { emitToWorkspace, sendWorkerCommand } from './worker-bridge';
import { notifyManagerTelegramEscalation } from './tg-manager-bot';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface ExamplePair {
  user: string;
  assistant: string;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

async function loadImageAsDataUrl(mediaUrl?: string | null): Promise<string | null> {
  if (!mediaUrl || !mediaUrl.startsWith('/api/uploads/')) return null;
  const filename = mediaUrl.slice('/api/uploads/'.length);
  const fullPath = getUploadFilePath(filename);
  if (!fullPath) return null;
  const ext = path.extname(filename).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) return null;
  try {
    const stat = await fs.stat(fullPath);
    if (stat.size > 6 * 1024 * 1024) return null; // skip huge files > 6MB
    const buf = await fs.readFile(fullPath);
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

const TONE_INSTRUCTIONS: Record<string, string> = {
  friendly: 'Общайся дружелюбно, тепло и естественно, как живой заботливый менеджер.',
  formal: 'Общайся в деловом, вежливом и уважительном стиле (на «Вы»).',
  expert: 'Общайся уверенно и экспертно, опираясь на факты и конкретику.',
  concise: 'Отвечай максимально коротко, чётко и без лишней воды.',
};

const LENGTH_INSTRUCTIONS: Record<string, string> = {
  short: 'Длина ответа: 1–2 коротких предложения (как в обычной переписке в мессенджере).',
  medium: 'Длина ответа: 2–4 предложения, структурированно и легко читаемо.',
  detailed: 'Можно давать развёрнутые и подробные ответы с деталями.',
};

export async function getOrCreateAiSettings(workspaceId: string): Promise<AiSettings> {
  return prisma.aiSettings.upsert({
    where: { workspaceId },
    create: { workspaceId },
    update: {},
  });
}

export function buildSystemPrompt(
  settings: AiSettings,
  contact?: {
    name?: string | null;
    phone?: string | null;
    tags?: string[];
    notes?: string | null;
    aiMemory?: string[];
  },
  options?: { allowEscalation?: boolean }
): string {
  const parts: string[] = [];

  parts.push(
    `Твоё имя: ${settings.assistantName || 'Ассистент'}.` +
      (settings.assistantRole ? ` Твоя роль: ${settings.assistantRole}.` : '') +
      (settings.companyName ? ` Компания: ${settings.companyName}.` : '')
  );

  parts.push(TONE_INSTRUCTIONS[settings.tone] || TONE_INSTRUCTIONS.friendly);
  parts.push(LENGTH_INSTRUCTIONS[settings.replyLength] || LENGTH_INSTRUCTIONS.short);
  parts.push(
    settings.useEmoji
      ? 'Уместно и аккуратно используй 1–2 эмодзи, если это подходит по контексту.'
      : 'Не используй эмодзи в ответах.'
  );

  if (settings.systemPrompt?.trim()) {
    parts.push(`\nОсновные инструкции:\n${settings.systemPrompt.trim()}`);
  }

  if (settings.knowledgeBase?.trim()) {
    parts.push(
      `\nБаза знаний компании (опирайся строго на эти факты, не выдумывай цены и условия):\n${settings.knowledgeBase.trim()}`
    );
  }

  if (settings.forbiddenTopics?.trim()) {
    parts.push(`\nЗапрещённые темы и ограничения (никогда не нарушай):\n${settings.forbiddenTopics.trim()}`);
  }

  if (options?.allowEscalation && settings.escalationEnabled) {
    parts.push(
      `\nПРАВИЛО УТОЧНЕНИЯ У МЕНЕДЖЕРА (ОЧЕНЬ ВАЖНО):` +
        `\nЕсли клиент задаёт вопрос, требующий уточнения у живого сотрудника/мастера (${settings.escalationTopics || 'свободное время записи, индивидуальная скидка, нестандартный запрос'}) или этой информации НЕТ в базе знаний — НЕ выдумывай ответ и НЕ подтверждай запись вслепую!` +
        `\nВместо этого начни свой ответ строго с тега:` +
        `\n[ESCALATE: <краткий конкретный вопрос менеджеру, что именно нужно уточнить с указанием деталей клиента>]` +
        `\nА на следующей строке напиши вежливое сообщение клиенту (например: «${settings.escalationClientPhrase || 'Секунду, уточню информацию и сразу вернусь к вам!'}»).` +
        `\nЕсли ответ есть в базе знаний и уточнение не нужно — НЕ используй тег [ESCALATE].`
    );
  }

  const examples = parseExamplePairs(settings.examplePairs);
  if (examples.length > 0) {
    const formatted = examples
      .map((ex, i) => `Пример ${i + 1}:\nКлиент: ${ex.user}\nОтвет: ${ex.assistant}`)
      .join('\n\n');
    parts.push(
      `\nПримеры стиля ответов (ВАЖНО: это просто образцы тона и формулировок, а НЕ история текущего клиента! Никогда не упоминай машины, товары, имена или факты из этих примеров, если сам текущий клиент их не называл):\n${formatted}`
    );
  }

  if (contact) {
    const info = [
      contact.name ? `Имя клиента: ${contact.name}` : null,
      contact.phone ? `Телефон: ${contact.phone}` : null,
      contact.tags && contact.tags.length > 0 ? `Теги: ${contact.tags.join(', ')}` : null,
      contact.notes ? `Заметки менеджера: ${contact.notes}` : null,
    ].filter(Boolean);
    if (info.length > 0) {
      parts.push(`\nДанные о текущем клиенте:\n${info.join('\n')}`);
    }
    if (contact.aiMemory && contact.aiMemory.length > 0) {
      parts.push(
        `\nСохранённая память о текущем клиенте (используй эти факты в диалоге естественно):\n- ${contact.aiMemory.join('\n- ')}`
      );
    }
  }

  parts.push(
    '\nОтвечай от первого лица как живой сотрудник в мессенджере. Не пиши «Как ИИ...» и не добавляй служебных префиксов. Отвечай строго по текущему диалогу с этим клиентом.'
  );

  return parts.join('\n');
}

export function parseEscalation(
  rawReply: string,
  fallbackClientPhrase: string
): { isEscalation: boolean; questionForManager: string; clientReply: string } {
  const match = rawReply.match(/\[ESCALATE:\s*([^\]]+)\]\s*([\s\S]*)/i);
  if (!match) {
    return { isEscalation: false, questionForManager: '', clientReply: rawReply.trim() };
  }
  const questionForManager = match[1].trim();
  const clientReply = match[2].trim() || fallbackClientPhrase || 'Секунду, уточню информацию и сразу вернусь к вам!';
  return { isEscalation: true, questionForManager, clientReply };
}

export function parseExamplePairs(raw: unknown): ExamplePair[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is ExamplePair =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as ExamplePair).user === 'string' &&
        typeof (item as ExamplePair).assistant === 'string' &&
        (item as ExamplePair).user.trim().length > 0 &&
        (item as ExamplePair).assistant.trim().length > 0
    )
    .slice(0, 20);
}

export async function callLlm(
  settings: Pick<AiSettings, 'baseUrl' | 'apiKey' | 'model' | 'temperature' | 'maxTokens'>,
  messages: ChatMessage[]
): Promise<{ content: string; model: string }> {
  const apiKey = settings.apiKey?.trim();
  if (!apiKey) {
    throw new Error('Не задан API-ключ LLM (укажите его в разделе «AI-ассистент»)');
  }

  const baseUrl = (settings.baseUrl || 'https://polza.ai/api/v1').replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model || 'openai/gpt-4o-mini',
        messages,
        temperature: settings.temperature ?? 0.7,
        max_tokens: settings.maxTokens ?? 500,
      }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | Array<{ type?: string; text?: string }>;
          reasoning?: string;
          reasoning_content?: string;
        };
      }>;
      model?: string;
      error?: { message?: string } | string;
    };

    if (!res.ok) {
      const hasImages = messages.some((m) => Array.isArray(m.content));
      if (hasImages && (res.status === 400 || res.status === 422)) {
        const textOnlyMessages: ChatMessage[] = messages.map((m) => {
          if (!Array.isArray(m.content)) return m;
          const textParts = m.content
            .map((p) => (p.type === 'text' ? p.text : '[Фото от клиента]'))
            .join('\n')
            .trim();
          return { role: m.role, content: textParts || '[Фото от клиента]' };
        });
        return callLlm(settings, textOnlyMessages);
      }
      const errMsg =
        typeof data.error === 'string'
          ? data.error
          : data.error?.message || `HTTP ${res.status} от LLM API`;
      throw new Error(errMsg);
    }

    const choice = data.choices?.[0];
    const rawContent = choice?.message?.content;
    let content = '';
    if (typeof rawContent === 'string') {
      content = rawContent.trim();
    } else if (Array.isArray(rawContent)) {
      content = rawContent
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .join('')
        .trim();
    }

    if (!content) {
      if (choice?.finish_reason === 'length') {
        throw new Error(
          'Модель потратила все токены на внутренние размышления. Увеличьте «Макс. токенов» (например, до 1024–2048).'
        );
      }
      throw new Error('LLM вернула пустой ответ');
    }

    return { content, model: data.model || settings.model };
  } finally {
    clearTimeout(timeout);
  }
}

export async function generateConversationReply(
  workspaceId: string,
  conversationId: string,
  options?: { allowEscalation?: boolean; managerNote?: string; followUpPrompt?: string }
): Promise<string> {
  const settings = await getOrCreateAiSettings(workspaceId);
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true },
  });
  if (!conversation) {
    throw new Error('Диалог не найден');
  }

  const limit = Math.max(2, Math.min(200, settings.historyLimit || 12));
  const recentMessages = await prisma.message.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  recentMessages.reverse();

  let systemContent = buildSystemPrompt(settings, conversation.contact, {
    allowEscalation: options?.allowEscalation,
  });

  if (options?.managerNote) {
    systemContent += `\n\nВАЖНОЕ УТОЧНЕНИЕ ОТ МЕНЕДЖЕРА/МАСТЕРА (только что получил(а) эту информацию, теперь красиво и естественно вернись к клиенту с этим ответом, НЕ используй тег [ESCALATE]):\n${options.managerNote}`;
  }

  if (options?.followUpPrompt) {
    systemContent += `\n\nЗАДАЧА АВТОДОЖИМА (НЕ используй тег [ESCALATE]):\n${options.followUpPrompt}`;
  }

  const llmMessages: ChatMessage[] = [{ role: 'system', content: systemContent }];

  // Attach up to 3 most recent incoming images when visionEnabled is true
  const imageMsgIds = new Set<string>();
  if (settings.visionEnabled) {
    for (let i = recentMessages.length - 1; i >= 0 && imageMsgIds.size < 3; i--) {
      const m = recentMessages[i];
      if (m.direction === MessageDirection.INCOMING && m.mediaType === 'image' && m.mediaUrl) {
        imageMsgIds.add(m.id);
      }
    }
  }

  // Real conversation history only (examples are already inside system prompt)
  for (const m of recentMessages) {
    const role = m.direction === MessageDirection.INCOMING ? 'user' : 'assistant';
    const textBody = (m.body || '').trim();

    if (role === 'user' && imageMsgIds.has(m.id)) {
      const dataUrl = await loadImageAsDataUrl(m.mediaUrl);
      if (dataUrl) {
        const parts: ChatContentPart[] = [
          { type: 'text', text: textBody || 'Посмотри, пожалуйста, это фото.' },
          { type: 'image_url', image_url: { url: dataUrl } },
        ];
        llmMessages.push({ role: 'user', content: parts });
        continue;
      }
    }

    const content =
      textBody ||
      (m.mediaType === 'image'
        ? '[Фото]'
        : m.mediaName
          ? `[Файл: ${m.mediaName}]`
          : '[Медиа]');
    llmMessages.push({ role, content });
  }

  if (options?.managerNote) {
    llmMessages.push({
      role: 'user',
      content:
        '[Системная команда: сформулируй сообщение клиенту с полученным от менеджера ответом. Не упоминай эту системную команду.]',
    });
  } else if (options?.followUpPrompt) {
    llmMessages.push({
      role: 'user',
      content:
        '[Системная команда: напиши клиенту мягкое напоминание по текущему диалогу. Не упоминай эту системную команду.]',
    });
  }

  const { content } = await callLlm(settings, llmMessages);
  return content;
}

export async function rewriteCampaignMessage(
  workspaceId: string,
  baseText: string,
  contact: { name?: string | null; phone?: string | null },
  customPrompt?: string | null
): Promise<string> {
  try {
    const settings = await getOrCreateAiSettings(workspaceId);
    if (!settings.apiKey?.trim()) {
      return baseText;
    }

    const instruction =
      customPrompt?.trim() ||
      settings.campaignRewritePrompt ||
      'Перефразируй сообщение естественно и дружелюбно, сохранив смысл, цифры и ссылки. Верни только готовый текст.';

    const { content } = await callLlm(
      { ...settings, temperature: Math.max(0.7, settings.temperature) },
      [
        {
          role: 'system',
          content:
            `${instruction}\nТвоё имя: ${settings.assistantName}. Тон: ${TONE_INSTRUCTIONS[settings.tone] || ''}` +
            (contact.name ? `\nИмя получателя: ${contact.name}` : ''),
        },
        {
          role: 'user',
          content: `Исходный текст рассылки:\n${baseText}`,
        },
      ]
    );
    return content || baseText;
  } catch (err) {
    console.error('[ai] Campaign rewrite failed, falling back to original text:', err);
    return baseText;
  }
}

// Per-conversation debounce buffer so rapid sequential client messages are glued together
const pendingDebounces = new Map<string, { timer: NodeJS.Timeout; texts: string[] }>();

export function cancelPendingAiReply(conversationId: string) {
  const entry = pendingDebounces.get(conversationId);
  if (entry) {
    clearTimeout(entry.timer);
    pendingDebounces.delete(conversationId);
  }
}

export function splitIntoBubbles(text: string, enabled: boolean): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (!enabled || clean.length < 160) return [clean];

  // 1. Prefer explicit paragraph splits
  const paragraphs = clean
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length >= 2 && paragraphs.length <= 3) {
    return paragraphs;
  }
  if (paragraphs.length > 3) {
    return [paragraphs[0], paragraphs[1], paragraphs.slice(2).join('\n\n')];
  }

  // 2. Otherwise split long single paragraph into 2 natural chunks on sentence boundaries
  const sentences = clean.match(/[^.!?…]+[.!?…]+(?:\s|$)|[^.!?…]+$/g)?.map((s) => s.trim()).filter(Boolean) || [clean];
  if (sentences.length < 2) return [clean];

  const mid = Math.ceil(sentences.length / 2);
  const first = sentences.slice(0, mid).join(' ').trim();
  const second = sentences.slice(mid).join(' ').trim();
  if (first.length < 30 || second.length < 30) return [clean];
  return [first, second];
}

async function sendAiBubblesWithTyping(
  workspaceId: string,
  conversationId: string,
  fullText: string,
  splitEnabled: boolean,
  options?: { checkAiEnabled?: boolean }
) {
  const bubbles = splitIntoBubbles(fullText, splitEnabled);
  for (let i = 0; i < bubbles.length; i++) {
    const chunk = bubbles[i];
    const conv = await prisma.conversation.findFirst({
      where: { id: conversationId, workspaceId },
      include: { contact: true, account: true },
    });
    if (!conv) return;
    if (options?.checkAiEnabled && conv.aiEnabled === false) return;

    // Realistic human typing duration (~4.8..6.8 chars/sec + reading pause, clamped 2..25 sec)
    const charsPerSec = 4.8 + Math.random() * 2.0;
    const basePause = 1.2 + Math.random() * 1.1;
    const typingSec = Math.round(Math.max(2, Math.min(25, chunk.length / charsPerSec + basePause)));

    await sendWorkerCommand(conv.channel, {
      type: 'chat.typing',
      accountId: conv.accountId,
      workspaceId,
      payload: {
        phone: conv.contact.phone,
        waJid: conv.contact.waJid,
        tgUserId: conv.contact.tgUserId,
        maxUserId: conv.contact.maxUserId,
        durationSec: typingSec,
      },
    });

    await new Promise((resolve) => setTimeout(resolve, typingSec * 1000));

    const stillActive = await prisma.conversation.findFirst({
      where: { id: conversationId, workspaceId },
      include: { contact: true, account: true },
    });
    if (!stillActive) return;
    if (options?.checkAiEnabled && stillActive.aiEnabled === false) return;

    await sendAiMessage(workspaceId, stillActive, chunk);

    // Small natural pause between consecutive bubbles
    if (i < bubbles.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, 900 + Math.floor(Math.random() * 700)));
    }
  }
}

/**
 * Called asynchronously after an incoming message is saved.
 * Uses a per-conversation debounce buffer to glue sequential messages from the client,
 * then updates client memory/tags, handles handoff keywords, generates the reply (or escalation),
 * shows realistic "typing...", and sends 1–3 natural bubbles.
 */
export async function triggerAutoReplyIfEnabled(
  workspaceId: string,
  conversationId: string,
  incomingText: string
) {
  try {
    const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
    if (!settings || !settings.apiKey?.trim()) {
      return;
    }

    const existing = pendingDebounces.get(conversationId);
    const texts = existing ? [...existing.texts, incomingText] : [incomingText];
    if (existing) {
      clearTimeout(existing.timer);
    }

    const debounceMs = Math.max(0, Math.min(30, settings.debounceSec ?? 5)) * 1000;

    const timer = setTimeout(() => {
      pendingDebounces.delete(conversationId);
      const combinedIncoming = texts.filter(Boolean).join('\n').trim() || incomingText;
      processBufferedIncomingMessage(workspaceId, conversationId, combinedIncoming).catch((err) =>
        console.error('[ai] processBufferedIncomingMessage failed:', err)
      );
    }, debounceMs);

    pendingDebounces.set(conversationId, { timer, texts });
  } catch (err) {
    console.error('[ai] triggerAutoReplyIfEnabled error:', err);
  }
}

async function processBufferedIncomingMessage(
  workspaceId: string,
  conversationId: string,
  combinedIncomingText: string
) {
  const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
  if (!settings || !settings.apiKey?.trim()) return;

  // 1. Update client memory & auto-tags in background once per glued batch
  if (settings.memoryEnabled || settings.autoTagsEnabled) {
    extractClientMemory(workspaceId, conversationId).catch((err) =>
      console.error('[ai] extractClientMemory error:', err)
    );
  }

  if (!settings.autoReplyEnabled) return;

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true, account: true },
  });
  if (!conversation) return;

  // Respect per-conversation toggle (false = paused by operator)
  if (conversation.aiEnabled === false) return;
  if (conversation.aiEnabled !== true && !settings.autoReplyChannels.includes(conversation.channel)) {
    return;
  }

  // Check handoff keywords
  const lower = combinedIncomingText.toLowerCase();
  const matchedKeyword = (settings.handoffKeywords || []).find(
    (kw) => kw.trim().length > 0 && lower.includes(kw.trim().toLowerCase())
  );

  if (matchedKeyword) {
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { aiEnabled: false },
    });
    if (settings.handoffPhrase?.trim()) {
      await sendAiMessage(workspaceId, conversation, settings.handoffPhrase.trim());
    }
    return;
  }

  // Initial "reading" pause before starting to type
  const minSec = Math.max(1, settings.replyDelayMinSec || 2);
  const maxSec = Math.max(minSec, settings.replyDelayMaxSec || 5);
  const readDelayMs = Math.floor((minSec + Math.random() * (maxSec - minSec)) * 1000);
  await new Promise((resolve) => setTimeout(resolve, readDelayMs));

  // If client sent another message during readDelayMs, let the newer batch handle it
  if (pendingDebounces.has(conversationId)) return;

  const freshConv = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true, account: true },
  });
  if (!freshConv || freshConv.aiEnabled === false) return;

  const rawReply = await generateConversationReply(workspaceId, conversationId, {
    allowEscalation: settings.escalationEnabled,
  });
  if (!rawReply) return;

  const parsed = parseEscalation(rawReply, settings.escalationClientPhrase);
  const replyText = parsed.clientReply;

  if (parsed.isEscalation) {
    const escalation = await prisma.aiEscalation.create({
      data: {
        workspaceId,
        conversationId: freshConv.id,
        clientMessage: combinedIncomingText,
        questionForManager: parsed.questionForManager,
      },
      include: {
        conversation: {
          include: {
            contact: true,
            account: { select: { id: true, label: true, channel: true } },
          },
        },
      },
    });
    emitToWorkspace(workspaceId, 'escalation:new', escalation);

    // Notify manager in Telegram if configured
    notifyManagerTelegramEscalation({
      botToken: settings.tgNotifyBotToken,
      chatId: settings.tgNotifyChatId,
      escalationId: escalation.id,
      contactName: freshConv.contact.name,
      contactPhone: freshConv.contact.phone,
      channel: freshConv.channel,
      clientMessage: combinedIncomingText,
      questionForManager: parsed.questionForManager,
      aiMemory: freshConv.contact.aiMemory,
    }).catch((err) => console.error('[ai] TG notify error:', err));
  }

  await sendAiBubblesWithTyping(
    workspaceId,
    conversationId,
    replyText,
    settings.splitLongReplies && !parsed.isEscalation,
    { checkAiEnabled: true }
  );
}

export async function resolveEscalationWithAi(
  workspaceId: string,
  escalationId: string,
  managerAnswer: string
) {
  const settings = await getOrCreateAiSettings(workspaceId);
  const escalation = await prisma.aiEscalation.findFirst({
    where: { id: escalationId, workspaceId },
    include: {
      conversation: {
        include: {
          contact: true,
          account: true,
        },
      },
    },
  });
  if (!escalation) {
    throw new Error('Запрос на уточнение не найден');
  }

  const replyText = await generateConversationReply(workspaceId, escalation.conversationId, {
    allowEscalation: false,
    managerNote: `Твой вопрос менеджеру был: "${escalation.questionForManager}".\nОтвет менеджера: "${managerAnswer}"`,
  });

  const updated = await prisma.aiEscalation.update({
    where: { id: escalation.id },
    data: {
      status: 'ANSWERED',
      managerAnswer,
      aiFinalReply: replyText,
      answeredAt: new Date(),
    },
    include: {
      conversation: {
        include: {
          contact: true,
          account: { select: { id: true, label: true, channel: true } },
        },
      },
    },
  });

  emitToWorkspace(workspaceId, 'escalation:updated', updated);

  // Deliver reply in natural bubbles with typing indicator in background
  sendAiBubblesWithTyping(
    workspaceId,
    escalation.conversationId,
    replyText,
    settings.splitLongReplies,
    { checkAiEnabled: false }
  ).catch((err) => console.error('[ai] Failed to deliver escalation follow-up:', err));

  return updated;
}

export async function extractClientMemory(workspaceId: string, conversationId: string) {
  const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
  if (!settings || (!settings.memoryEnabled && !settings.autoTagsEnabled) || !settings.apiKey?.trim()) {
    return;
  }

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true },
  });
  if (!conversation) return;

  const recent = await prisma.message.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: 'desc' },
    take: 8,
  });
  recent.reverse();
  if (recent.length === 0) return;

  const dialogText = recent
    .map((m) => `${m.direction === MessageDirection.INCOMING ? 'Клиент' : 'Менеджер'}: ${m.body || '[Медиа]'}`)
    .join('\n');

  const existingMemory = conversation.contact.aiMemory || [];
  const existingTags = conversation.contact.tags || [];
  const allowedAutoTags = settings.autoTagsEnabled ? settings.autoTagsList || [] : [];

  const { content } = await callLlm(
    {
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      temperature: 0.1,
      maxTokens: 1024,
    },
    [
      {
        role: 'system',
        content:
          `Ты модуль структурированной CRM-карточки клиента. Заполняй и обновляй только сухие постоянные данные клиента в формате «Поле: Значение».\n` +
          (settings.memoryEnabled
            ? `Что нужно сохранять: ${settings.memoryInstructions}\nТекущие поля карточки: ${JSON.stringify(existingMemory)}\n`
            : '') +
          (allowedAutoTags.length > 0
            ? `Доступные авто-теги стадии/интереса: ${JSON.stringify(allowedAutoTags)}\nТекущие теги клиента: ${JSON.stringify(existingTags)}\n`
            : '') +
          `Верни ТОЛЬКО валидный JSON без пояснений и markdown-обёрток:\n` +
          `{"name": "Имя клиента или null", "facts": ["Авто: BMW X5 (2 класс)", "Услуга: Полировка", "Цена: 15 000 ₽", "Запись: 22 декабря"], "tags": ["тег1"]}\n` +
          `СТРОГИЕ ПРАВИЛА:\n` +
          `1. Каждый элемент в "facts" ОБЯЗАТЕЛЬНО пиши строго в формате "Короткий ключ: короткое значение" (например: "Авто: ...", "Услуга: ...", "Цена: ...", "Запись: ...", "Бонус: ...", "Бюджет: ...", "Город: ...").\n` +
          `2. НИКОГДА не сохраняй временные действия, вопросы или пересказ диалога вроде «Клиент уточняет...», «Клиент спрашивает...», «Клиент прислал фото», «Перенесена и согласована...». Только сухие данные!\n` +
          `3. Если значение поля изменилось (например, новая дата записи, другая услуга или цена) — ЗАМЕНИ старое значение в том же ключе, НЕ создавай дубли и синонимы (нельзя одновременно «Авто» и «Автомобиль»).\n` +
          `4. Максимум 10 коротких полей. Убирай лишний мусор из старой памяти, если он не соответствует формату «Поле: Значение».\n` +
          `5. В "tags" выбирай ТОЛЬКО теги из списка доступных авто-тегов (0–3 самых точных текущих тега).`,
      },
      { role: 'user', content: dialogText },
    ]
  );

  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return;

  const parsed = JSON.parse(jsonMatch[0]) as {
    name?: string | null;
    facts?: unknown;
    tags?: unknown;
  };

  let nextFacts = existingMemory;
  if (settings.memoryEnabled && Array.isArray(parsed.facts)) {
    const byKey = new Map<string, string>();
    for (const raw of parsed.facts) {
      if (typeof raw !== 'string') continue;
      const clean = raw.trim();
      if (!clean) continue;
      const colonIdx = clean.indexOf(':');
      const dedupeKey =
        colonIdx > 0 ? clean.slice(0, colonIdx).trim().toLowerCase() : clean.toLowerCase();
      byKey.set(dedupeKey, clean);
    }
    nextFacts = Array.from(byKey.values()).slice(0, 10);
  }

  // Merge AI auto-tags while preserving custom manual tags not in autoTagsList
  let nextTags = existingTags;
  if (allowedAutoTags.length > 0 && Array.isArray(parsed.tags)) {
    const allowedLower = new Set(allowedAutoTags.map((t) => t.toLowerCase()));
    const manualTags = existingTags.filter((t) => !allowedLower.has(t.toLowerCase()));
    const aiSelected = parsed.tags
      .filter((t): t is string => typeof t === 'string' && allowedLower.has(t.trim().toLowerCase()))
      .map((t) => {
        const canonical = allowedAutoTags.find((a) => a.toLowerCase() === t.trim().toLowerCase());
        return canonical || t.trim();
      })
      .slice(0, 3);
    nextTags = Array.from(new Set([...manualTags, ...aiSelected]));
  }

  const extractedName =
    typeof parsed.name === 'string' && parsed.name.trim().length > 1 ? parsed.name.trim() : null;

  const updatedContact = await prisma.contact.update({
    where: { id: conversation.contact.id },
    data: {
      ...(settings.memoryEnabled ? { aiMemory: nextFacts } : {}),
      ...(allowedAutoTags.length > 0 ? { tags: nextTags } : {}),
      ...(!conversation.contact.name && extractedName ? { name: extractedName } : {}),
    },
  });

  emitToWorkspace(workspaceId, 'contact:updated', updatedContact);
}

async function sendAiMessage(
  workspaceId: string,
  conversation: {
    id: string;
    accountId: string;
    channel: 'WHATSAPP' | 'TELEGRAM' | 'MAX';
    contact: { phone: string; waJid: string | null; tgUserId: string | null; maxUserId: string | null };
  },
  body: string
) {
  const now = new Date();
  const message = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      accountId: conversation.accountId,
      direction: MessageDirection.OUTGOING,
      body,
      status: MessageStatus.PENDING,
    },
  });

  const updatedConversation = await prisma.conversation.update({
    where: { id: conversation.id },
    data: {
      lastMessage: body.slice(0, 200),
      lastMessageAt: now,
      lastOutgoingAt: now,
    },
    include: {
      contact: true,
      account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
    },
  });

  emitToWorkspace(workspaceId, 'message:new', { conversation: updatedConversation, message });

  await sendWorkerCommand(conversation.channel, {
    type: 'message.send',
    accountId: conversation.accountId,
    workspaceId,
    payload: {
      messageId: message.id,
      phone: conversation.contact.phone,
      waJid: conversation.contact.waJid,
      tgUserId: conversation.contact.tgUserId,
      maxUserId: conversation.contact.maxUserId,
      body,
    },
  });
}

export function startAiFollowUpWorker() {
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const enabledWorkspaces = await prisma.aiSettings.findMany({
        where: {
          autoReplyEnabled: true,
          followUpEnabled: true,
          apiKey: { not: null },
        },
      });

      const nowMs = Date.now();
      for (const settings of enabledWorkspaces) {
        if (!settings.apiKey?.trim()) continue;
        const delayMs = Math.max(5, settings.followUpDelayMinutes || 180) * 60_000;
        const maxCount = Math.max(1, Math.min(5, settings.followUpMaxCount || 2));
        const cutoff = new Date(nowMs - delayMs);

        const candidates = await prisma.conversation.findMany({
          where: {
            workspaceId: settings.workspaceId,
            aiEnabled: { not: false },
            channel: { in: settings.autoReplyChannels },
            followUpCount: { lt: maxCount },
            lastOutgoingAt: { not: null, lte: cutoff },
          },
          include: {
            contact: true,
            account: true,
            escalations: { where: { status: 'PENDING' }, select: { id: true } },
          },
          take: 10,
        });

        for (const conv of candidates) {
          // Skip if client already replied after our last outgoing message
          if (conv.lastIncomingAt && conv.lastOutgoingAt && conv.lastIncomingAt >= conv.lastOutgoingAt) {
            continue;
          }
          // Skip if waiting on manager escalation or client currently typing
          if (conv.escalations.length > 0 || pendingDebounces.has(conv.id)) {
            continue;
          }
          // Skip if account is not connected
          if (conv.account.status !== 'CONNECTED') {
            continue;
          }

          try {
            // Increment first to prevent duplicate sends across ticks
            await prisma.conversation.update({
              where: { id: conv.id },
              data: { followUpCount: { increment: 1 }, lastOutgoingAt: new Date() },
            });

            const followUpText = await generateConversationReply(settings.workspaceId, conv.id, {
              allowEscalation: false,
              followUpPrompt: settings.followUpPrompt,
            });
            if (!followUpText) continue;

            await sendAiBubblesWithTyping(
              settings.workspaceId,
              conv.id,
              followUpText,
              settings.splitLongReplies,
              { checkAiEnabled: true }
            );
          } catch (err) {
            console.error(`[ai] Follow-up failed for conversation ${conv.id}:`, err);
          }
        }
      }
    } finally {
      running = false;
    }
  };

  setInterval(() => {
    tick().catch((err) => console.error('[ai] Follow-up tick error:', err));
  }, 60_000);
  console.log('[ai] Auto follow-up worker started');
}
