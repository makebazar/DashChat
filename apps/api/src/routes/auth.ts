import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { prisma } from '../lib/prisma';
import { hashPassword, requireAuth, signToken, verifyPassword } from '../lib/auth';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6),
  name: z.string().min(1),
  workspaceName: z.string().min(1),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export async function authRoutes(app: FastifyInstance) {
  app.post('/api/auth/register', async (request, reply) => {
    const parsed = registerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: parsed.error.flatten() });
    }
    const { email, password, name, workspaceName } = parsed.data;
    const normalizedEmail = email.toLowerCase().trim();

    const existing = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existing) {
      return reply.status(409).send({ error: 'Пользователь с таким email уже существует' });
    }

    const passwordHash = await hashPassword(password);
    const result = await prisma.$transaction(async (tx) => {
      const workspace = await tx.workspace.create({
        data: { name: workspaceName.trim() },
      });
      const user = await tx.user.create({
        data: { email: normalizedEmail, name: name.trim(), passwordHash },
      });
      await tx.workspaceMember.create({
        data: { workspaceId: workspace.id, userId: user.id, role: 'OWNER' },
      });
      return { workspace, user };
    });

    const token = signToken({
      userId: result.user.id,
      workspaceId: result.workspace.id,
      role: 'OWNER',
      email: result.user.email,
    });

    return reply.status(201).send({
      token,
      user: { id: result.user.id, email: result.user.email, name: result.user.name, role: 'OWNER' },
      workspace: result.workspace,
    });
  });

  app.post('/api/auth/login', async (request, reply) => {
    const parsed = loginSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: 'Введите корректный email и пароль' });
    }
    const { email, password } = parsed.data;
    const user = await prisma.user.findUnique({
      where: { email: email.toLowerCase().trim() },
      include: { memberships: { include: { workspace: true } } },
    });

    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      return reply.status(401).send({ error: 'Неверный email или пароль' });
    }

    const membership = user.memberships[0];
    if (!membership) {
      return reply.status(403).send({ error: 'Нет доступного рабочего пространства' });
    }

    const token = signToken({
      userId: user.id,
      workspaceId: membership.workspaceId,
      role: membership.role,
      email: user.email,
    });

    return {
      token,
      user: { id: user.id, email: user.email, name: user.name, role: membership.role },
      workspace: membership.workspace,
    };
  });

  app.get('/api/auth/me', { preHandler: requireAuth }, async (request) => {
    const { userId, workspaceId, role } = request.auth!;
    const [user, workspace] = await Promise.all([
      prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, email: true, name: true },
      }),
      prisma.workspace.findUnique({ where: { id: workspaceId } }),
    ]);
    return { user: { ...user, role }, workspace };
  });
}
