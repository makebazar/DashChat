import { io, Socket } from 'socket.io-client';

export const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:4000';

export function getToken(): string | null {
  if (typeof window === 'undefined') return null;
  return localStorage.getItem('omnireach_token');
}

export function setToken(token: string) {
  localStorage.setItem('omnireach_token', token);
}

export function clearToken() {
  localStorage.removeItem('omnireach_token');
}

export async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const headers: Record<string, string> = {
    ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers as Record<string, string>),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${API_URL}${path}`, {
    ...options,
    headers,
  });

  if (res.status === 401 && typeof window !== 'undefined' && !path.startsWith('/api/auth/')) {
    clearToken();
    window.location.href = '/login';
    throw new Error('Unauthorized');
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    let msg = 'Ошибка запроса к API';
    if (typeof data?.error === 'string') {
      msg = data.error;
    } else if (data?.error?.fieldErrors) {
      msg = Object.entries(data.error.fieldErrors)
        .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
        .join('; ');
    }
    throw new Error(msg);
  }
  return data as T;
}

let socketInstance: Socket | null = null;

export function getSocket(): Socket | null {
  if (typeof window === 'undefined') return null;
  const token = getToken();
  if (!token) return null;

  if (!socketInstance) {
    socketInstance = io(API_URL, {
      auth: { token },
      transports: ['websocket', 'polling'],
    });
  }
  return socketInstance;
}

export function disconnectSocket() {
  if (socketInstance) {
    socketInstance.disconnect();
    socketInstance = null;
  }
}
