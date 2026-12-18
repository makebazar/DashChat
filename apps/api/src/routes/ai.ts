import { ChannelType } from '@prisma/client';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth } from '../lib/auth';
import {
  buildSystemPrompt,
  callLlm,
  ChatMessage,
  getOrCreateAiSettings,
  resolveEscalationWithAi,
} from '../lib/ai';
import { testTelegramManagerBot } from '../lib/tg-manager-bot';
import { emitToWorkspace } from '../lib/worker-bridge';

const updateAiSettingsSchema = z.object({
  provider: z.string().max(64).optional(),
  baseUrl: z.string().max(500).optional(),
  apiKey: z.string().nullable().optional(),
  model: z.string().max(128).optional(),
  temperature: z.coerce.number().optional(),
  maxTokens: z.coerce.number().optional(),
  assistantName: z.string().max(64).optional(),
  assistantRole: z.string().max(128).optional(),
  companyName: z.string().max(128).optional(),
  timezone: z.string().max(64).optional(),
  tone: z.string().max(32).optional(),
  replyLength: z.string().max(32).optional(),
  useEmoji: z.boolean().optional(),
  systemPrompt: z.string().max(50000).optional(),
  knowledgeBase: z.string().max(500000).optional(),
  forbiddenTopics: z.string().max(20000).optional(),
  examplePairs: z
    .array(
      z.object({
        user: z.string(),
        assistant: z.string(),
      })
    )
    .max(50)
    .optional(),
  autoReplyEnabled: z.boolean().optional(),
  autoReplyChannels: z.array(z.nativeEnum(ChannelType)).optional(),
  replyDelayMinSec: z.coerce.number().optional(),
  replyDelayMaxSec: z.coerce.number().optional(),
  historyLimit: z.coerce.number().optional(),
  pauseOnHumanReply: z.boolean().optional(),
  handoffKeywords: z.array(z.string()).max(100).optional(),
  handoffPhrase: z.string().max(1000).optional(),
  escalationEnabled: z.boolean().optional(),
  escalationTopics: z.string().max(4000).optional(),
  escalationClientPhrase: z.string().max(1000).optional(),
  tgNotifyBotToken: z.string().max(300).nullable().optional(),
  tgNotifyChatId: z.string().max(128).nullable().optional(),
  memoryEnabled: z.boolean().optional(),
  memoryInstructions: z.string().max(4000).optional(),
  autoTagsEnabled: z.boolean().optional(),
  autoTagsList: z.array(z.string()).max(30).optional(),
  debounceSec: z.coerce.number().optional(),
  splitLongReplies: z.boolean().optional(),
  visionEnabled: z.boolean().optional(),
  followUpEnabled: z.boolean().optional(),
  followUpDelayMinutes: z.coerce.number().optional(),
  followUpMaxCount: z.coerce.number().optional(),
  followUpPrompt: z.string().max(4000).optional(),
  copilotEnabled: z.boolean().optional(),
  campaignRewritePrompt: z.string().max(8000).optional(),
});

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function maskSecret(secret?: string | null): string {
  if (!secret) return '';
  if (secret.length <= 10) return '•••';
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

export async function aiRoutes(app: FastifyInstance) {
  app.get('/api/ai/settings', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const settings = await getOrCreateAiSettings(workspaceId);
    return {
      ...settings,
      apiKey: maskSecret(settings.apiKey),
      hasApiKey: Boolean(settings.apiKey),
      tgNotifyBotToken: maskSecret(settings.tgNotifyBotToken),
      hasTgNotifyBotToken: Boolean(settings.tgNotifyBotToken),
    };
  });

  app.put('/api/ai/settings', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = updateAiSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      return reply.status(400).send({
        error: firstIssue
          ? `Ошибка в поле "${firstIssue.path.join('.')}": ${firstIssue.message}`
          : 'Некорректные данные настроек AI',
      });
    }

    const existing = await getOrCreateAiSettings(workspaceId);
    const data = parsed.data;

    // Do not overwrite real secrets with masked preview strings
    let nextApiKey: string | null | undefined = undefined;
    if (data.apiKey !== undefined) {
      const trimmed = (data.apiKey || '').trim();
      if (trimmed === '') {
        nextApiKey = null;
      } else if (!trimmed.includes('...') && trimmed !== '•••') {
        nextApiKey = trimmed;
      }
    }

    let nextTgToken: string | null | undefined = undefined;
    if (data.tgNotifyBotToken !== undefined) {
      const trimmed = (data.tgNotifyBotToken || '').trim();
      if (trimmed === '') {
        nextTgToken = null;
      } else if (!trimmed.includes('...') && trimmed !== '•••') {
        nextTgToken = trimmed;
      }
    }

    const nextMinDelay =
      data.replyDelayMinSec !== undefined
        ? Math.round(clamp(data.replyDelayMinSec, 1, 120))
        : existing.replyDelayMinSec;
    const nextMaxDelay =
      data.replyDelayMaxSec !== undefined
        ? Math.max(nextMinDelay, Math.round(clamp(data.replyDelayMaxSec, 1, 300)))
        : Math.max(nextMinDelay, existing.replyDelayMaxSec);

    const updated = await prisma.aiSettings.update({
      where: { id: existing.id },
      data: {
        ...(data.provider !== undefined && data.provider.trim() ? { provider: data.provider.trim() } : {}),
        ...(data.baseUrl !== undefined && data.baseUrl.trim() ? { baseUrl: data.baseUrl.trim() } : {}),
        ...(nextApiKey !== undefined ? { apiKey: nextApiKey } : {}),
        ...(data.model !== undefined && data.model.trim() ? { model: data.model.trim() } : {}),
        ...(data.temperature !== undefined ? { temperature: clamp(data.temperature, 0, 2) } : {}),
        ...(data.maxTokens !== undefined ? { maxTokens: Math.round(clamp(data.maxTokens, 50, 131072)) } : {}),
        ...(data.assistantName !== undefined && data.assistantName.trim()
          ? { assistantName: data.assistantName.trim() }
          : {}),
        ...(data.assistantRole !== undefined ? { assistantRole: data.assistantRole.trim() } : {}),
        ...(data.companyName !== undefined ? { companyName: data.companyName.trim() } : {}),
        ...(data.tone !== undefined ? { tone: data.tone } : {}),
        ...(data.replyLength !== undefined ? { replyLength: data.replyLength } : {}),
        ...(data.useEmoji !== undefined ? { useEmoji: data.useEmoji } : {}),
        ...(data.systemPrompt !== undefined ? { systemPrompt: data.systemPrompt } : {}),
        ...(data.knowledgeBase !== undefined ? { knowledgeBase: data.knowledgeBase } : {}),
        ...(data.forbiddenTopics !== undefined ? { forbiddenTopics: data.forbiddenTopics } : {}),
        ...(data.examplePairs !== undefined ? { examplePairs: data.examplePairs } : {}),
        ...(data.autoReplyEnabled !== undefined ? { autoReplyEnabled: data.autoReplyEnabled } : {}),
        ...(data.autoReplyChannels !== undefined ? { autoReplyChannels: data.autoReplyChannels } : {}),
        replyDelayMinSec: nextMinDelay,
        replyDelayMaxSec: nextMaxDelay,
        ...(data.historyLimit !== undefined ? { historyLimit: Math.round(clamp(data.historyLimit, 2, 200)) } : {}),
        ...(data.pauseOnHumanReply !== undefined ? { pauseOnHumanReply: data.pauseOnHumanReply } : {}),
        ...(data.handoffKeywords !== undefined
          ? { handoffKeywords: data.handoffKeywords.map((s) => s.trim()).filter(Boolean) }
          : {}),
        ...(data.handoffPhrase !== undefined ? { handoffPhrase: data.handoffPhrase } : {}),
        ...(data.escalationEnabled !== undefined ? { escalationEnabled: data.escalationEnabled } : {}),
        ...(data.escalationTopics !== undefined ? { escalationTopics: data.escalationTopics } : {}),
        ...(data.escalationClientPhrase !== undefined
          ? { escalationClientPhrase: data.escalationClientPhrase }
          : {}),
        ...(nextTgToken !== undefined ? { tgNotifyBotToken: nextTgToken } : {}),
        ...(data.tgNotifyChatId !== undefined
          ? { tgNotifyChatId: data.tgNotifyChatId?.trim() || null }
          : {}),
        ...(data.memoryEnabled !== undefined ? { memoryEnabled: data.memoryEnabled } : {}),
        ...(data.memoryInstructions !== undefined ? { memoryInstructions: data.memoryInstructions } : {}),
        ...(data.autoTagsEnabled !== undefined ? { autoTagsEnabled: data.autoTagsEnabled } : {}),
        ...(data.autoTagsList !== undefined
          ? { autoTagsList: data.autoTagsList.map((s) => s.trim()).filter(Boolean).slice(0, 30) }
          : {}),
        ...(data.debounceSec !== undefined ? { debounceSec: Math.round(clamp(data.debounceSec, 0, 30)) } : {}),
        ...(data.splitLongReplies !== undefined ? { splitLongReplies: data.splitLongReplies } : {}),
        ...(data.visionEnabled !== undefined ? { visionEnabled: data.visionEnabled } : {}),
        ...(data.followUpEnabled !== undefined ? { followUpEnabled: data.followUpEnabled } : {}),
        ...(data.followUpDelayMinutes !== undefined
          ? { followUpDelayMinutes: Math.round(clamp(data.followUpDelayMinutes, 5, 10080)) }
          : {}),
        ...(data.followUpMaxCount !== undefined
          ? { followUpMaxCount: Math.round(clamp(data.followUpMaxCount, 1, 5)) }
          : {}),
        ...(data.followUpPrompt !== undefined ? { followUpPrompt: data.followUpPrompt } : {}),
        ...(data.copilotEnabled !== undefined ? { copilotEnabled: data.copilotEnabled } : {}),
        ...(data.campaignRewritePrompt !== undefined ? { campaignRewritePrompt: data.campaignRewritePrompt } : {}),
      },
    });

    return {
      ...updated,
      apiKey: maskSecret(updated.apiKey),
      hasApiKey: Boolean(updated.apiKey),
      tgNotifyBotToken: maskSecret(updated.tgNotifyBotToken),
      hasTgNotifyBotToken: Boolean(updated.tgNotifyBotToken),
    };
  });

  app.post('/api/ai/test-tg-notify', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const body = (request.body as { tgNotifyBotToken?: string; tgNotifyChatId?: string }) || {};
    const saved = await getOrCreateAiSettings(workspaceId);
    const token =
      body.tgNotifyBotToken && !body.tgNotifyBotToken.includes('...') && body.tgNotifyBotToken !== '•••'
        ? body.tgNotifyBotToken.trim()
        : saved.tgNotifyBotToken;
    const chatId = body.tgNotifyChatId?.trim() || saved.tgNotifyChatId;

    if (!token || !chatId) {
      return { ok: false, error: 'Укажите токен Telegram-бота и Chat ID' };
    }
    try {
      await testTelegramManagerBot(token, chatId);
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Ошибка отправки в Telegram',
      };
    }
  });

  app.post('/api/ai/test-connection', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const body = (request.body as { baseUrl?: string; apiKey?: string; model?: string }) || {};
    const saved = await getOrCreateAiSettings(workspaceId);

    const apiKeyToUse =
      body.apiKey && !body.apiKey.includes('...') ? body.apiKey.trim() : saved.apiKey;
    const start = Date.now();
    try {
      const res = await callLlm(
        {
          baseUrl: body.baseUrl?.trim() || saved.baseUrl,
          apiKey: apiKeyToUse,
          model: body.model?.trim() || saved.model,
          temperature: 0.2,
          maxTokens: 512,
        },
        [{ role: 'user', content: 'Ответь одним словом: Работаю!' }]
      );
      return {
        ok: true,
        reply: res.content,
        model: res.model,
        latencyMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Date.now() - start,
        error: err instanceof Error ? err.message : 'Ошибка подключения к LLM',
      };
    }
  });

  app.post('/api/ai/sandbox', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const body = (request.body as {
      messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
      contactName?: string;
    }) || {};

    const settings = await getOrCreateAiSettings(workspaceId);
    const llmMessages: ChatMessage[] = [
      {
        role: 'system',
        content: buildSystemPrompt(settings, { name: body.contactName || 'Тестовый клиент' }),
      },
    ];

    for (const m of body.messages || []) {
      if (m.content?.trim()) {
        llmMessages.push({ role: m.role, content: m.content.trim() });
      }
    }

    try {
      const res = await callLlm(settings, llmMessages);
      return { reply: res.content, model: res.model };
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Ошибка генерации ответа',
      });
    }
  });

  app.post('/api/ai/parse-price', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const body =
      (request.body as {
        rawText?: string;
        imageDataUrl?: string;
        fileName?: string;
      }) || {};

    const rawText = (body.rawText || '').trim();
    const imageDataUrl = (body.imageDataUrl || '').trim();

    if (!rawText && !imageDataUrl) {
      return reply.status(400).send({ error: 'Прикрепите фото прайса, файл или вставьте текст прайса' });
    }

    const settings = await getOrCreateAiSettings(workspaceId);
    if (!settings.apiKey) {
      return reply.status(400).send({ error: 'Сначала укажите и сохраните API-ключ LLM' });
    }

    const systemInstruction = [
      'Ты — эксперт по структурированию прайс-листов компьютерных клубов.',
      'Твоя задача: извлечь ВСЕ цены, зоны, тарифы, пакеты, разделение Будни/Выходные, время действия (Утро/День/Вечер/Ночь), цены для VIP/Буткемпа/PS5/консолей и важные условия из переданного прайса.',
      'Правила:',
      '1. НЕ придумывай ни одной цифры или тарифа, которых нет в исходнике.',
      '2. Сгруппируй удобно по зонам (например: ### Стандарт, ### Буткемп, ### VIP, ### PS5 / Консоли).',
      '3. Внутри каждой зоны чётко укажи: почасовая оплата, пакеты (3ч, 5ч, День, Ночь и т.д.), и раздельно Будни (Пн–Чт) / Выходные (Пт–Вс), если в прайсе есть такое разделение.',
      '4. Сохрани все точные цены в рублях (₽) и временные интервалы (например: Ночь 22:00–08:00).',
      '5. Верни ТОЛЬКО готовый чистый структурированный текст прайса для базы знаний AI-администратора, без лишних вступлений и комментариев.',
    ].join('\n');

    const userContent: ChatMessage['content'] = imageDataUrl
      ? [
          {
            type: 'text',
            text: rawText
              ? `Распознай и структурируй этот прайс-лист компьютерного клуба.\nДополнительный текст:\n${rawText}`
              : 'Распознай и структурируй весь этот прайс-лист компьютерного клуба максимально точно.',
          },
          {
            type: 'image_url',
            image_url: { url: imageDataUrl },
          },
        ]
      : `Структурируй этот прайс-лист компьютерного клуба (${body.fileName || 'текст'}):\n\n${rawText.slice(0, 60000)}`;

    const messages: ChatMessage[] = [
      { role: 'system', content: systemInstruction },
      { role: 'user', content: userContent },
    ];

    try {
      const res = await callLlm(
        {
          baseUrl: settings.baseUrl,
          apiKey: settings.apiKey,
          model: settings.model,
          temperature: 0.1,
          maxTokens: 4096,
        },
        messages
      );
      return { ok: true, parsedPrice: res.content.trim(), model: res.model };
    } catch (firstErr) {
      // If image parsing failed because configured model doesn't support Vision (e.g. text-only DeepSeek),
      // automatically retry with openai/gpt-4o-mini on the same aggregator API key.
      if (imageDataUrl && !settings.model.includes('gpt-4o') && !settings.model.includes('gemini')) {
        try {
          const fallbackRes = await callLlm(
            {
              baseUrl: settings.baseUrl,
              apiKey: settings.apiKey,
              model: 'openai/gpt-4o-mini',
              temperature: 0.1,
              maxTokens: 4096,
            },
            messages
          );
          return { ok: true, parsedPrice: fallbackRes.content.trim(), model: fallbackRes.model };
        } catch (fallbackErr) {
          return reply.status(400).send({
            error:
              fallbackErr instanceof Error
                ? fallbackErr.message
                : 'Не удалось распознать прайс с изображения',
          });
        }
      }
      return reply.status(400).send({
        error: firstErr instanceof Error ? firstErr.message : 'Не удалось распознать прайс',
      });
    }
  });

  app.get('/api/ai/escalations/pending-count', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const count = await prisma.aiEscalation.count({
      where: { workspaceId, status: 'PENDING' },
    });
    return { pendingCount: count };
  });

  app.get('/api/ai/escalations', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const { status } = (request.query as { status?: string }) || {};
    return prisma.aiEscalation.findMany({
      where: {
        workspaceId,
        ...(status && status !== 'ALL' ? { status } : {}),
      },
      include: {
        conversation: {
          include: {
            contact: true,
            account: { select: { id: true, label: true, channel: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
  });

  app.post('/api/ai/escalations/:id/answer', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const { managerAnswer } = (request.body as { managerAnswer?: string }) || {};
    if (!managerAnswer?.trim()) {
      return reply.status(400).send({ error: 'Введите ответ для AI-ассистента' });
    }
    try {
      const updated = await resolveEscalationWithAi(workspaceId, id, managerAnswer.trim());
      return updated;
    } catch (err) {
      return reply.status(400).send({
        error: err instanceof Error ? err.message : 'Не удалось отправить ответ через AI',
      });
    }
  });

  app.post('/api/ai/escalations/:id/dismiss', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const existing = await prisma.aiEscalation.findFirst({ where: { id, workspaceId } });
    if (!existing) return reply.status(404).send({ error: 'Запрос не найден' });
    const updated = await prisma.aiEscalation.update({
      where: { id: existing.id },
      data: { status: 'DISMISSED', answeredAt: new Date() },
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
    return updated;
  });

  app.delete('/api/ai/escalations/:id', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const { id } = request.params as { id: string };
    const existing = await prisma.aiEscalation.findFirst({ where: { id, workspaceId } });
    if (!existing) return reply.status(404).send({ error: 'Запрос не найден' });
    await prisma.aiEscalation.delete({ where: { id: existing.id } });
    emitToWorkspace(workspaceId, 'escalation:deleted', { id: existing.id });
    return { ok: true, id: existing.id };
  });
}
