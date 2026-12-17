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
  parseExamplePairs,
} from '../lib/ai';

const updateAiSettingsSchema = z.object({
  provider: z.string().min(1).max(64).optional(),
  baseUrl: z.string().url().optional(),
  apiKey: z.string().nullable().optional(),
  model: z.string().min(1).max(128).optional(),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(50).max(4096).optional(),
  assistantName: z.string().min(1).max(64).optional(),
  assistantRole: z.string().max(128).optional(),
  companyName: z.string().max(128).optional(),
  tone: z.enum(['friendly', 'formal', 'expert', 'concise']).optional(),
  replyLength: z.enum(['short', 'medium', 'detailed']).optional(),
  useEmoji: z.boolean().optional(),
  systemPrompt: z.string().max(8000).optional(),
  knowledgeBase: z.string().max(30000).optional(),
  forbiddenTopics: z.string().max(4000).optional(),
  examplePairs: z
    .array(
      z.object({
        user: z.string(),
        assistant: z.string(),
      })
    )
    .max(20)
    .optional(),
  autoReplyEnabled: z.boolean().optional(),
  autoReplyChannels: z.array(z.nativeEnum(ChannelType)).optional(),
  replyDelayMinSec: z.number().int().min(1).max(120).optional(),
  replyDelayMaxSec: z.number().int().min(1).max(300).optional(),
  historyLimit: z.number().int().min(2).max(40).optional(),
  pauseOnHumanReply: z.boolean().optional(),
  handoffKeywords: z.array(z.string()).max(50).optional(),
  handoffPhrase: z.string().max(500).optional(),
  copilotEnabled: z.boolean().optional(),
  campaignRewritePrompt: z.string().max(4000).optional(),
});

export async function aiRoutes(app: FastifyInstance) {
  app.get('/api/ai/settings', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const settings = await getOrCreateAiSettings(workspaceId);
    return {
      ...settings,
      apiKey: settings.apiKey ? `${settings.apiKey.slice(0, 6)}...${settings.apiKey.slice(-4)}` : '',
      hasApiKey: Boolean(settings.apiKey),
    };
  });

  app.put('/api/ai/settings', { preHandler: requireAuth }, async (request, reply) => {
    const { workspaceId } = request.auth!;
    const parsed = updateAiSettingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }

    const existing = await getOrCreateAiSettings(workspaceId);
    const data = parsed.data;

    // Do not overwrite real apiKey with masked preview string
    let nextApiKey: string | null | undefined = undefined;
    if (data.apiKey !== undefined) {
      const trimmed = (data.apiKey || '').trim();
      if (trimmed === '') {
        nextApiKey = null;
      } else if (!trimmed.includes('...')) {
        nextApiKey = trimmed;
      }
    }

    const updated = await prisma.aiSettings.update({
      where: { id: existing.id },
      data: {
        ...(data.provider !== undefined ? { provider: data.provider } : {}),
        ...(data.baseUrl !== undefined ? { baseUrl: data.baseUrl.trim() } : {}),
        ...(nextApiKey !== undefined ? { apiKey: nextApiKey } : {}),
        ...(data.model !== undefined ? { model: data.model.trim() } : {}),
        ...(data.temperature !== undefined ? { temperature: data.temperature } : {}),
        ...(data.maxTokens !== undefined ? { maxTokens: data.maxTokens } : {}),
        ...(data.assistantName !== undefined ? { assistantName: data.assistantName.trim() } : {}),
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
        ...(data.replyDelayMinSec !== undefined ? { replyDelayMinSec: data.replyDelayMinSec } : {}),
        ...(data.replyDelayMaxSec !== undefined
          ? { replyDelayMaxSec: Math.max(data.replyDelayMinSec ?? existing.replyDelayMinSec, data.replyDelayMaxSec) }
          : {}),
        ...(data.historyLimit !== undefined ? { historyLimit: data.historyLimit } : {}),
        ...(data.pauseOnHumanReply !== undefined ? { pauseOnHumanReply: data.pauseOnHumanReply } : {}),
        ...(data.handoffKeywords !== undefined
          ? { handoffKeywords: data.handoffKeywords.map((s) => s.trim()).filter(Boolean) }
          : {}),
        ...(data.handoffPhrase !== undefined ? { handoffPhrase: data.handoffPhrase } : {}),
        ...(data.copilotEnabled !== undefined ? { copilotEnabled: data.copilotEnabled } : {}),
        ...(data.campaignRewritePrompt !== undefined ? { campaignRewritePrompt: data.campaignRewritePrompt } : {}),
      },
    });

    return {
      ...updated,
      apiKey: updated.apiKey ? `${updated.apiKey.slice(0, 6)}...${updated.apiKey.slice(-4)}` : '',
      hasApiKey: Boolean(updated.apiKey),
    };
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
          maxTokens: 40,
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

    for (const ex of parseExamplePairs(settings.examplePairs)) {
      llmMessages.push({ role: 'user', content: ex.user });
      llmMessages.push({ role: 'assistant', content: ex.assistant });
    }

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
}
