import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { FastifyReply, FastifyRequest } from 'fastify';
import { prisma } from './prisma';

const JWT_SECRET = process.env.JWT_SECRET || 'dev-secret-change-me';

export interface AuthPayload {
  userId: string;
  workspaceId: string;
  role: string;
  email: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: AuthPayload;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export function signToken(payload: AuthPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '30d' });
}

export function signSocketToken(payload: AuthPayload): string {
  return jwt.sign(payload, JWT_SECRET, { expiresIn: '2h' });
}

export function verifyToken(token: string): AuthPayload {
  return jwt.verify(token, JWT_SECRET) as AuthPayload;
}

export async function requireAuth(request: FastifyRequest, reply: FastifyReply) {
  const apiKeyHeader = request.headers['x-api-key'];
  const apiKey = typeof apiKeyHeader === 'string' ? apiKeyHeader.trim() : '';
  if (apiKey) {
    const workspace = await prisma.workspace.findUnique({
      where: { apiKey },
      select: { id: true, name: true },
    });
    if (!workspace) {
      return reply.status(401).send({ error: 'Invalid API key' });
    }
    request.auth = {
      userId: `integration:${workspace.id}`,
      workspaceId: workspace.id,
      role: 'OWNER',
      email: `integration+${workspace.id}@dashchat.local`,
    };
    return;
  }

  const header = request.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return reply.status(401).send({ error: 'Unauthorized' });
  }
  const token = header.slice(7);
  try {
    request.auth = verifyToken(token);
  } catch {
    return reply.status(401).send({ error: 'Invalid or expired token' });
  }
}
