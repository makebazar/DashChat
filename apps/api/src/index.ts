import fs from 'node:fs/promises';
import path from 'node:path';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import { Server as SocketIOServer } from 'socket.io';
import { verifyToken } from './lib/auth';
import { getUploadFilePath } from './lib/uploads';
import { setSocketServer, startWorkerBridge } from './lib/worker-bridge';
import { startCampaignWorker } from './lib/campaign-queue';
import { resolveEscalationWithAi, startAiFollowUpWorker } from './lib/ai';
import { startTelegramManagerBotPoller } from './lib/tg-manager-bot';
import { startMaxManagerBotPoller } from './lib/max-manager-bot';
import { startResilienceWatchdog } from './lib/resilience';
import { authRoutes } from './routes/auth';
import { accountRoutes } from './routes/accounts';
import { contactRoutes } from './routes/contacts';
import { campaignRoutes } from './routes/campaigns';
import { conversationRoutes } from './routes/conversations';
import { aiRoutes } from './routes/ai';
import { integrationRoutes } from './routes/integration';

const PORT = Number(process.env.PORT || 4000);
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';

const MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

async function main() {
  const app = Fastify({ logger: true, bodyLimit: 15 * 1024 * 1024 });

  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    const raw = typeof body === 'string' ? body.trim() : '';
    if (!raw) return done(null, {});
    try {
      done(null, JSON.parse(raw));
    } catch (err) {
      done(err as Error);
    }
  });

  await app.register(cors, {
    origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN.split(',').map((s) => s.trim()),
    credentials: true,
  });

  app.get('/health', async () => ({ status: 'ok', ts: new Date().toISOString() }));

  app.get('/api/uploads/:filename', async (request, reply) => {
    const { filename } = request.params as { filename: string };
    const fullPath = getUploadFilePath(filename);
    if (!fullPath) return reply.status(400).send({ error: 'Invalid filename' });
    try {
      const data = await fs.readFile(fullPath);
      const ext = path.extname(filename).toLowerCase();
      reply.header('Content-Type', MIME_BY_EXT[ext] || 'application/octet-stream');
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
      return reply.send(data);
    } catch {
      return reply.status(404).send({ error: 'File not found' });
    }
  });

  await authRoutes(app);
  await accountRoutes(app);
  await contactRoutes(app);
  await campaignRoutes(app);
  await conversationRoutes(app);
  await aiRoutes(app);
  await integrationRoutes(app);

  // Attach Socket.IO to Fastify's underlying HTTP server
  const io = new SocketIOServer(app.server, {
    cors: {
      origin: CORS_ORIGIN === '*' ? true : CORS_ORIGIN.split(',').map((s) => s.trim()),
      credentials: true,
    },
  });

  io.use((socket, next) => {
    const token = socket.handshake.auth?.token as string | undefined;
    if (!token) return next(new Error('Unauthorized'));
    try {
      const payload = verifyToken(token);
      socket.data.auth = payload;
      next();
    } catch {
      next(new Error('Invalid token'));
    }
  });

  io.on('connection', (socket) => {
    const workspaceId = socket.data.auth?.workspaceId as string;
    if (workspaceId) {
      socket.join(`workspace:${workspaceId}`);
    }
  });

  setSocketServer(io);
  await startWorkerBridge();
  startCampaignWorker();
  startAiFollowUpWorker();
  startTelegramManagerBotPoller(resolveEscalationWithAi);
  startMaxManagerBotPoller(resolveEscalationWithAi);
  startResilienceWatchdog();

  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`[api] OmniReach Core API listening on :${PORT}`);
}

main().catch((err) => {
  console.error('[api] Fatal error:', err);
  process.exit(1);
});
