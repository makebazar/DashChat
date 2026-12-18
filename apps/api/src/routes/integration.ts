import crypto from 'node:crypto';
import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { requireAuth, signSocketToken } from '../lib/auth';

const provisionSchema = z.object({
  externalRef: z.string().min(2).max(128),
  name: z.string().min(1).max(160),
});

function generateApiKey(): string {
  return `dc_live_${crypto.randomBytes(24).toString('hex')}`;
}

function verifyMasterSecret(provided: string | undefined): boolean {
  const expected = (process.env.DASHCHAT_INTEGRATION_SECRET || '').trim();
  if (!expected || !provided) return false;
  const a = Buffer.from(provided.trim());
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export async function integrationRoutes(app: FastifyInstance) {
  /**
   * Seamless workspace auto-provisioning for external apps (e.g. DashAdmin).
   * Protected by shared DASHCHAT_INTEGRATION_SECRET in X-Master-Secret header.
   */
  app.post('/api/integration/provision', async (request, reply) => {
    const header = request.headers['x-master-secret'];
    const provided = typeof header === 'string' ? header : undefined;
    if (!verifyMasterSecret(provided)) {
      return reply.status(401).send({ error: 'Invalid or missing integration master secret' });
    }

    const parsed = provisionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }

    const externalRef = parsed.data.externalRef.trim();
    const name = parsed.data.name.trim();

    let workspace = await prisma.workspace.findUnique({
      where: { externalRef },
    });

    if (!workspace) {
      workspace = await prisma.workspace.create({
        data: {
          name,
          externalRef,
          apiKey: generateApiKey(),
          plan: 'PRO',
        },
      });
    } else if (!workspace.apiKey) {
      workspace = await prisma.workspace.update({
        where: { id: workspace.id },
        data: {
          apiKey: generateApiKey(),
          ...(name && workspace.name !== name ? { name } : {}),
        },
      });
    } else if (name && workspace.name !== name) {
      workspace = await prisma.workspace.update({
        where: { id: workspace.id },
        data: { name },
      });
    }

    return {
      workspaceId: workspace.id,
      name: workspace.name,
      externalRef: workspace.externalRef,
      apiKey: workspace.apiKey,
    };
  });

  /**
   * Issues a short-lived Socket.IO JWT for a workspace authenticated via X-API-Key or Bearer token.
   */
  app.post('/api/integration/socket-token', { preHandler: requireAuth }, async (request) => {
    const auth = request.auth!;
    return {
      token: signSocketToken(auth),
      workspaceId: auth.workspaceId,
    };
  });

  /**
   * Returns connection health and summary counters for the authenticated workspace.
   */
  app.get('/api/integration/status', { preHandler: requireAuth }, async (request) => {
    const { workspaceId } = request.auth!;
    const [workspace, accountsTotal, accountsConnected, pendingEscalations] = await Promise.all([
      prisma.workspace.findUnique({
        where: { id: workspaceId },
        select: { id: true, name: true, externalRef: true, plan: true },
      }),
      prisma.channelAccount.count({ where: { workspaceId } }),
      prisma.channelAccount.count({ where: { workspaceId, status: 'CONNECTED' } }),
      prisma.aiEscalation.count({ where: { workspaceId, status: 'PENDING' } }),
    ]);

    return {
      ok: true,
      workspace,
      accountsTotal,
      accountsConnected,
      pendingEscalations,
    };
  });
}
