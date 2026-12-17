import Fastify from 'fastify';
import cors from '@fastify/cors';
import { Server as SocketIOServer } from 'socket.io';
import { verifyToken } from './lib/auth';
import { setSocketServer, startWorkerBridge } from './lib/worker-bridge';
import { startCampaignWorker } from './lib/campaign-queue';
import { authRoutes } from './routes/auth';
import { accountRoutes } from './routes/accounts';
import { contactRoutes } from './routes/contacts';
import { campaignRoutes } from './routes/campaigns';
import { conversationRoutes } from './routes/conversations';

const PORT = Number(process.env.PORT || 4000);
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';

async function main() {
  const app = Fastify({ logger: true, bodyLimit: 5 * 1024 * 1024 });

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

  await authRoutes(app);
  await accountRoutes(app);
  await contactRoutes(app);
  await campaignRoutes(app);
  await conversationRoutes(app);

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

  await app.listen({ port: PORT, host: '0.0.0.0' });
  console.log(`[api] OmniReach Core API listening on :${PORT}`);
}

main().catch((err) => {
  console.error('[api] Fatal error:', err);
  process.exit(1);
});
