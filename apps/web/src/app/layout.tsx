import type { Metadata } from 'next';
import './globals.css';

export const metadata: Metadata = {
  title: 'DashChat — Омниканальные рассылки и единое окно чатов',
  description: 'SaaS-платформа для рассылок и диалогов в WhatsApp и Telegram',
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="ru">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}
