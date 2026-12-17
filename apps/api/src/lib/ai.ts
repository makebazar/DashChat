import { AiSettings, MessageDirection, MessageStatus } from '@prisma/client';
import { prisma } from './prisma';
import { emitToWorkspace, sendWorkerCommand } from './worker-bridge';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface ExamplePair {
  user: string;
  assistant: string;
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
  contact?: { name?: string | null; phone?: string | null; tags?: string[]; notes?: string | null }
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
  }

  parts.push(
    '\nОтвечай от первого лица как живой сотрудник в мессенджере. Не пиши «Как ИИ...» и не добавляй служебных префиксов. Отвечай строго по текущему диалогу с этим клиентом.'
  );

  return parts.join('\n');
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
  conversationId: string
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

  const llmMessages: ChatMessage[] = [
    { role: 'system', content: buildSystemPrompt(settings, conversation.contact) },
  ];

  // Real conversation history only (examples are already inside system prompt)
  for (const m of recentMessages) {
    const content = (m.body || '').trim() || (m.mediaName ? `[Файл: ${m.mediaName}]` : '[Медиа]');
    llmMessages.push({
      role: m.direction === MessageDirection.INCOMING ? 'user' : 'assistant',
      content,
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

/**
 * Called asynchronously after an incoming message is saved.
 * Checks if AI auto-reply is enabled for this workspace/channel/conversation,
 * handles handoff keywords, generates the reply, shows a realistic "typing..."
 * indicator proportional to the reply length, and then sends the message.
 */
export async function triggerAutoReplyIfEnabled(
  workspaceId: string,
  conversationId: string,
  incomingText: string
) {
  try {
    const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
    if (!settings || !settings.autoReplyEnabled || !settings.apiKey?.trim()) {
      return;
    }

    const conversation = await prisma.conversation.findFirst({
      where: { id: conversationId, workspaceId },
      include: { contact: true, account: true },
    });
    if (!conversation) return;

    // Respect per-conversation toggle (false = paused by operator)
    if (conversation.aiEnabled === false) return;
    // Check allowed channels unless explicitly forced true on this conversation
    if (conversation.aiEnabled !== true && !settings.autoReplyChannels.includes(conversation.channel)) {
      return;
    }

    // Check handoff keywords
    const lower = incomingText.toLowerCase();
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

    setTimeout(async () => {
      try {
        const freshConv = await prisma.conversation.findFirst({
          where: { id: conversationId, workspaceId },
          include: { contact: true, account: true },
        });
        if (!freshConv || freshConv.aiEnabled === false) return;

        // 1. Generate reply first so we know its exact length
        const replyText = await generateConversationReply(workspaceId, conversationId);
        if (!replyText) return;

        // 2. Calculate realistic human typing duration (~5.5 chars/sec, clamped 2..30 sec)
        const typingSec = Math.round(Math.max(2, Math.min(30, replyText.length / 5.5 + 1.5)));

        // 3. Tell worker to show "typing..." indicator for typingSec seconds
        await sendWorkerCommand(freshConv.channel, {
          type: 'chat.typing',
          accountId: freshConv.accountId,
          workspaceId,
          payload: {
            phone: freshConv.contact.phone,
            waJid: freshConv.contact.waJid,
            tgUserId: freshConv.contact.tgUserId,
            maxUserId: freshConv.contact.maxUserId,
            durationSec: typingSec,
          },
        });

        // 4. Wait while typing, then re-check if human operator jumped in
        await new Promise((resolve) => setTimeout(resolve, typingSec * 1000));

        const stillActive = await prisma.conversation.findFirst({
          where: { id: conversationId, workspaceId },
          include: { contact: true, account: true },
        });
        if (!stillActive || stillActive.aiEnabled === false) return;

        await sendAiMessage(workspaceId, stillActive, replyText);
      } catch (err) {
        console.error('[ai] Auto-reply execution failed:', err);
      }
    }, readDelayMs);
  } catch (err) {
    console.error('[ai] triggerAutoReplyIfEnabled error:', err);
  }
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
      lastMessageAt: new Date(),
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
