import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const UPLOADS_DIR = process.env.UPLOADS_DIR || path.join(process.cwd(), 'uploads');

export async function saveBase64Media(
  base64Data: string,
  originalName?: string,
  mimeType?: string
): Promise<{ filename: string; url: string; mediaType: 'image' | 'document'; mime: string }> {
  await fs.mkdir(UPLOADS_DIR, { recursive: true });

  let mime = mimeType || 'application/octet-stream';
  let rawB64 = base64Data;
  const match = base64Data.match(/^data:([^;]+);base64,(.*)$/s);
  if (match) {
    mime = match[1];
    rawB64 = match[2];
  }

  const isImage = mime.startsWith('image/');
  const extFromName = originalName ? path.extname(originalName).replace(/[^a-zA-Z0-9.]/g, '') : '';
  const extFromMime =
    mime === 'image/png'
      ? '.png'
      : mime === 'image/webp'
        ? '.webp'
        : mime === 'application/pdf'
          ? '.pdf'
          : isImage
            ? '.jpg'
            : '.bin';
  const ext = extFromName || extFromMime;
  const filename = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${ext}`;

  const buf = Buffer.from(rawB64, 'base64');
  await fs.writeFile(path.join(UPLOADS_DIR, filename), buf);

  return {
    filename,
    url: `/api/uploads/${filename}`,
    mediaType: isImage ? 'image' : 'document',
    mime,
  };
}

export function getUploadFilePath(filename: string): string | null {
  const safe = path.basename(filename);
  if (safe !== filename || safe.includes('..')) return null;
  return path.join(UPLOADS_DIR, safe);
}
