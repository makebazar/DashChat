import fs from 'node:fs/promises';
import path from 'node:path';
import { AiSettings, MessageDirection, MessageStatus } from '@prisma/client';
import { prisma } from './prisma';
import { getUploadFilePath } from './uploads';
import { emitToWorkspace, sendWorkerCommand } from './worker-bridge';
import { notifyManagerTelegramEscalation } from './tg-manager-bot';
import { notifyManagerMaxEscalation } from './max-manager-bot';
import { extractFirstName } from './phone';
import { redis } from './redis';

const SHORT_ACK_RE =
  /^[\s.,!?:;-]*(?:ок|окей|ok|okay|лады|ладно|хорошо|хор|понял|поняла|понятно|ясно|жду|жд[её]м|принял|приняла|ага|угу|давай|супер|отлично|класс|круто|спс|спасибо|благодарю|до\s+встречи|до\s+вечера|увидимся|👍+|👌+|🤝+|🙏+|🔥+|\+)[\s.,!?:;)-]*$/i;

export function isShortAckMessage(text?: string | null): boolean {
  const body = (text || '').trim();
  if (!body || body.length > 32) return false;
  return SHORT_ACK_RE.test(body);
}

async function setAiTypingState(
  workspaceId: string,
  conversationId: string,
  typing: boolean,
  ttlSec = 25
) {
  try {
    const key = `ai:typing:${conversationId}`;
    if (typing) {
      await redis.set(key, '1', 'EX', Math.max(5, Math.min(60, Math.ceil(ttlSec))));
    } else {
      await redis.del(key);
    }
  } catch {
    // ignore redis error
  }
  emitToWorkspace(workspaceId, 'ai:typing', { conversationId, typing });
}

const SYSTEM_CONTACT_NAME_RE =
  /^(безопасность|поддержка|служба поддержки|уведомления|сервис|администрация|max|max\s+для\s+бизнеса|telegram|whatsapp|system|security|support)$/i;

const SYSTEM_MESSAGE_PATTERNS: RegExp[] = [
  /ваш профиль временно ограничен/i,
  /обнаружили вход в профиль/i,
  /новый вход[\s\S]{0,120}устройств/i,
  /пройдите восстановление профиля/i,
  /передаю ваш вопрос живому специалисту/i,
  /код подтверждения/i,
  /код для входа в telegram/i,
  /приглашает вас подключить бизнес-аккаунт/i,
  /статус изменен на бизнес-аккаунт/i,
  /спасибо,\s*что подключили бизнес-аккаунт/i,
  /^если у вас возникли вопросы,\s*вы можете обратиться в поддержку[.!]*$/i,
];

const HOSTILE_OR_OPTOUT_PATTERNS: RegExp[] = [
  /(?:не\s+пиши(?:те)?|отпиши(?:те)?|удали(?:те)?\s+(?:мой\s+)?номер|больше\s+не\s+(?:пиши|беспокой)|в\s+чс|отстань)/i,
  /^\s*(?:хуй\s*вам|пош[её]л\s+на\s*хуй|иди\s+на\s*хуй|нахуй|отъебись|заебали?)\s*[!.]*\s*$/i,
];

export function isSystemOrServiceMessage(
  contact?: { name?: string | null; phone?: string | null } | null,
  text?: string | null
): boolean {
  const name = (contact?.name || '').trim();
  const phone = (contact?.phone || '').trim();
  if (name && SYSTEM_CONTACT_NAME_RE.test(name)) return true;
  if (phone === '+42777' || phone === '42777' || phone === 'tg:777000') return true;
  // MAX service accounts often have short numeric IDs (< 1_000_000) without phone numbers
  const maxIdMatch = phone.match(/^max:(\d+)$/i);
  if (maxIdMatch && Number(maxIdMatch[1]) > 0 && Number(maxIdMatch[1]) < 1_000_000) {
    return true;
  }
  const body = (text || '').trim();
  if (body && SYSTEM_MESSAGE_PATTERNS.some((re) => re.test(body))) return true;
  return false;
}

export function isHostileOrOptOutMessage(text?: string | null): boolean {
  const body = (text || '').trim();
  if (!body) return false;
  return HOSTILE_OR_OPTOUT_PATTERNS.some((re) => re.test(body));
}

const FORBIDDEN_MEMORY_KEY_RE =
  /^(?:цена|прайс|тариф\s+цена|стоимость|баланс|бонус(?:ы)?|сч[её]т|депозит)/i;

export function isForbiddenMemoryFact(fact?: string | null): boolean {
  const clean = (fact || '').trim();
  if (!clean) return true;
  const colonIdx = clean.indexOf(':');
  const key = colonIdx > 0 ? clean.slice(0, colonIdx).trim() : clean;
  return FORBIDDEN_MEMORY_KEY_RE.test(key);
}

const BOOKING_CONFIRM_CLAIM_RE =
  /(?:бронь\s+(?:уже\s+)?(?:подтверждена|оформлена|поставлена|готова|закреплена|сделана|записана)|(?:уже\s+)?забронировал[аи]?\s+(?:за\s+тобой|для\s+тебя|тебе|вам|место|пк|ps|пс|комп)|(?:я\s+)?записал[аи]?\s+(?:бронь|тебя\s+на|вас\s+на|за\s+тобой)|место\s+(?:уже\s+)?(?:забронировано|закреплено|поставлено)|придержу\s+(?:за\s+тобой|для\s+тебя|тебе|вам|пк|место))/i;

const BOOKING_OFFER_ONLY_RE =
  /(?:могу\s+(?:забронировать|придержать|оформить)|хочешь[,\s]+(?:забронирую|придержу|оформлю)|забронировать\?|оформляем\?|подтвердить\?)/i;

export function looksLikeBookingConfirmation(text?: string | null): boolean {
  const body = (text || '').trim();
  if (!body) return false;
  if (!BOOKING_CONFIRM_CLAIM_RE.test(body)) return false;
  // If the entire reply is only a question/offer without a confirmation statement, allow it
  if (BOOKING_OFFER_ONLY_RE.test(body) && !/бронь\s+(?:подтверждена|оформлена)|записал[аи]?\s+бронь|забронировал[аи]?/i.test(body)) {
    return false;
  }
  return true;
}

function formatClubDateTimeContext(rawTimezone?: string | null): string {
  const tz = (rawTimezone || 'Europe/Moscow').trim() || 'Europe/Moscow';
  const now = new Date();
  let safeTz = tz;
  try {
    new Intl.DateTimeFormat('ru-RU', { timeZone: safeTz }).format(now);
  } catch {
    safeTz = 'Europe/Moscow';
  }

  const fmt = new Intl.DateTimeFormat('ru-RU', {
    timeZone: safeTz,
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });

  const parts = fmt.formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value || '';
  const weekday = get('weekday').toLowerCase();
  const hour = Number(get('hour') || '0');
  const minute = get('minute') || '00';
  const dateStr = `${weekday}, ${get('day')} ${get('month')} ${get('year')}, ${String(hour).padStart(2, '0')}:${minute}`;

  const isWeekend = weekday.includes('пятниц') || weekday.includes('суббот') || weekday.includes('воскресен');
  const isNight = hour >= 22 || hour < 8;
  const dayTypeLabel = isWeekend ? 'ВЫХОДНОЙ тариф (Пт–Вс)' : 'БУДНИЙ тариф (Пн–Чт)';
  const periodLabel = isNight ? 'НОЧНОЕ время (22:00–08:00)' : 'ДНЕВНОЕ время';

  return (
    `ТЕКУЩАЯ ДАТА И ВРЕМЯ В КЛУБЕ (${safeTz}): ${dateStr}.\n` +
    `Сейчас действует: ${dayTypeLabel}, ${periodLabel}. ` +
    `Опирайся на эту дату и время, когда клиент спрашивает цены «сейчас», «сегодня», «завтра» или «ночью».`
  );
}

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: 'auto' | 'low' | 'high' } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface ExamplePair {
  user: string;
  assistant: string;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

async function loadImageAsDataUrl(mediaUrl?: string | null): Promise<string | null> {
  if (!mediaUrl || !mediaUrl.startsWith('/api/uploads/')) return null;
  const filename = mediaUrl.slice('/api/uploads/'.length);
  const fullPath = getUploadFilePath(filename);
  if (!fullPath) return null;
  const ext = path.extname(filename).toLowerCase();
  const mime = IMAGE_MIME_BY_EXT[ext];
  if (!mime) return null;
  try {
    const stat = await fs.stat(fullPath);
    if (stat.size > 6 * 1024 * 1024) return null; // skip huge files > 6MB
    const buf = await fs.readFile(fullPath);
    return `data:${mime};base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

const TONE_INSTRUCTIONS: Record<string, string> = {
  friendly: 'Общайся дружелюбно, тепло и естественно, как живой заботливый администратор клуба.',
  formal: 'Общайся в деловом, вежливом и уважительном стиле (на «Вы»).',
  expert: 'Общайся уверенно и экспертно, опираясь на факты и конкретику.',
  concise: 'Отвечай максимально коротко, чётко и без лишней воды.',
};

const LENGTH_INSTRUCTIONS: Record<string, string> = {
  short: 'Длина ответа: 1–2 коротких предложения (как в обычной переписке в мессенджере).',
  medium: 'Длина ответа: 2–4 предложения, структурированно и легко читаемо.',
  detailed: 'Можно давать развёрнутые и подробные ответы с деталями.',
};

export async function getOrCreateAiSettings(workspaceId: string): Promise<AiSettings> {
  return prisma.aiSettings.upsert({
    where: { workspaceId },
    create: { workspaceId },
    update: {},
  });
}

export function buildSystemPrompt(
  settings: AiSettings,
  contact?: {
    name?: string | null;
    phone?: string | null;
    tags?: string[];
    notes?: string | null;
    aiMemory?: string[];
  },
  options?: { allowEscalation?: boolean; pendingEscalations?: string[] }
): string {
  const parts: string[] = [];

  parts.push(
    `Твоё имя: ${settings.assistantName || 'Администратор'}.` +
      (settings.assistantRole ? ` Твоя роль: ${settings.assistantRole}.` : '') +
      (settings.companyName ? ` Клуб / Компания: ${settings.companyName}.` : '')
  );

  parts.push(formatClubDateTimeContext((settings as AiSettings & { timezone?: string }).timezone));

  parts.push(TONE_INSTRUCTIONS[settings.tone] || TONE_INSTRUCTIONS.friendly);
  parts.push(LENGTH_INSTRUCTIONS[settings.replyLength] || LENGTH_INSTRUCTIONS.short);
  parts.push(
    settings.useEmoji
      ? 'Используй эмодзи редко и уместно (максимум 1 на сообщение, не ставь смайлик в конце каждой фразы).'
      : 'Не используй эмодзи в ответах.'
  );

  if (settings.systemPrompt?.trim()) {
    parts.push(`\nОсновные инструкции:\n${settings.systemPrompt.trim()}`);
  }

  parts.push(
    `\nКАК ОБЩАТЬСЯ КАК ЖИВОЙ ЧЕЛОВЕК (ОЧЕНЬ ВАЖНО):` +
      `\n- Пиши просто, естественно и коротко — как реальный администратор клуба в мессенджере. Без канцеляризмов («бронь подтверждена: ...», «к сожалению, назвать не смогу», «буду рад помочь»).` +
      `\n- Держи ЕДИНОЕ обращение («ты» ИЛИ «вы») на протяжении всего диалога! Посмотри предыдущие сообщения: если уже общались на «ты» — продолжай строго на «ты», если на «вы» — на «вы», никогда не перескакивай.` +
      `\n- Никогда не повторяй свою же фразу или вопрос из прошлого сообщения (например, не спрашивай имя дважды и не пиши два раза подряд «Секунду, уточню у админа»).` +
      `\n- КОГДА ЛУЧШЕ ПРОМОЛЧАТЬ: если гость просто написал короткую реакцию/подтверждение («ок», «окей», «лады», «хорошо», «понял», «жду», «спс», «спасибо», «до вечера», «👍») после того, как ты уже пообещал(а) уточнить у админа ИЛИ уже закрыл(а) вопрос/бронь — верни строго один тег [NO_REPLY] без какого-либо другого текста! Живой человек не отвечает новым абзацем на каждое «ок».` +
      `\n\nПОНИМАНИЕ РАЗГОВОРНОГО ВРЕМЕНИ И КОНТЕКСТА:` +
      `\n- Правильно понимай разговорное время на русском: «на час дня» / «в час дня» / «к часу» = 13:00 (это ВРЕМЯ начала, а не длительность 1 час!), «в два дня» = 14:00, «полвторого» = 13:30, «к 8 вечера» / «к 8» = 20:00, «к полуночи» = 00:00, «сейчас» = текущее время клуба.` +
      `\n- Если гость отказался от предыдущего варианта («не спасибо», «отбой») и позже задал новый вопрос без указания времени (например, «А PS2 свободна?») — НЕ притягивай старое время (например, 20:00) от прошлой отклонённой брони! Сначала коротко уточни, на какое время (прямо сейчас или к конкретному часу), или если из контекста ясно «сейчас» — проверяй на сейчас.` +
      `\n\nРАСЧЁТ ЦЕНЫ ПО ВРЕМЕНИ:` +
      `\n- Если гость спрашивает, сколько будет стоить конкретный ПК или сессия на интервал (например, «ПК 24 с 04:00 до 06:30» или «приду через 2 часа и просижу до 12 дня») — сначала найди зону этого ПК в разделе «Распределение ПК по зонам» в Базе знаний, затем посчитай цену САМ по прайсу (включая дробные часы, например 2,5 ч = 2,5 × почасовой тариф, и подскажи, если пакет 3 ч или 5 ч выходит выгоднее). НЕ делай [ESCALATE] ради расчёта цены!` +
      `\n- Внимательно разбей ВЕСЬ интервал от точного времени прихода до времени ухода на все отрезки (например: 20:40–22:00 вечерний + 22:00–08:00 ночной + 08:00–12:00 дневной), НЕ пропускай ни одного часа и сложи все части.` +
      `\n\nГРАНИЦЫ РОЛИ (СТРОГО):` +
      `\n- Ты общаешься ТОЛЬКО по вопросам клуба (тарифы, зоны, железо, свободные ПК, бронь, адрес, игры, акции, режим работы).` +
      `\n- НЕ отвечай на посторонние темы (маршруты в другие города, математика/число Пи, домашние задания, политика, погода и т.д.) — вежливо скажи, что помогаешь только по вопросам клуба.` +
      `\n- НИКОГДА не используй слово «мастер» — в клубе работают «администраторы / админы в зале».`
  );

  if (settings.knowledgeBase?.trim()) {
    parts.push(
      `\nБаза знаний клуба (опирайся строго на эти факты, не выдумывай цены и условия):\n${settings.knowledgeBase.trim()}`
    );
  }

  if (settings.forbiddenTopics?.trim()) {
    parts.push(`\nЗапрещённые темы и ограничения (никогда не нарушай):\n${settings.forbiddenTopics.trim()}`);
  }

  if (options?.pendingEscalations && options.pendingEscalations.length > 0) {
    parts.push(
      `\nАКТИВНЫЕ УТОЧНЕНИЯ (ты УЖЕ спросил(а) об этом у админа в зале и ждёшь его ответ):` +
        `\n- ${options.pendingEscalations.join('\n- ')}` +
        `\nНЕ создавай повторный [ESCALATE] по ТЕМ ЖЕ условиям и НЕ повторяй «Секунду, уточню у админа...»! Если гость просто написал «ок / лады / жду / хорошо» — верни строго [NO_REPLY].` +
        `\nНО если гость ИЗМЕНИЛ условия (например, поменял время с 20:00 на 13:00 или сменил зону/ПК) — смело используй новый [ESCALATE: ...] с обновлёнными условиями, система сама заменит старую заявку.`
    );
  }

  if (options?.allowEscalation && settings.escalationEnabled) {
    parts.push(
      `\nПРАВИЛО УТОЧНЕНИЯ У АДМИНИСТРАТОРА В ЗАЛЕ (ОЧЕНЬ ВАЖНО):` +
        `\nЕсли клиент задаёт вопрос ПО КЛУБУ, требующий уточнения у живого администратора на смене (${settings.escalationTopics || 'свободные ПК, бронь на конкретное время, установка игры, забытые вещи'}) или нужного факта о клубе НЕТ в базе знаний — НЕ выдумывай ответ и НЕ подтверждай бронь вслепую!` +
        `\nСТРОГИЙ ЗАПРЕТ НА БРОНЬ БЕЗ АДМИНА: НИКОГДА не пиши «бронь оформлена», «бронь подтверждена», «записал бронь», «забронировал за тобой» или «придержу место», пока администратор в зале явно не подтвердил эту бронь в ответе на твоё уточнение! Если гость просит забронировать место — ВСЕГДА начинай ответ с [ESCALATE: ...].` +
        `\nВместо этого начни свой ответ строго с тега:` +
        `\n[ESCALATE: <краткий конкретный вопрос администратору на смене с деталями гостя>]` +
        `\nА на следующей строке напиши вежливое сообщение гостю (например: «${settings.escalationClientPhrase || 'Секунду, уточню у админа в зале и сразу вернусь!'}»).` +
        `\nВАЖНО: НИКОГДА не используй тег [ESCALATE] для оффтопа (не по теме клуба) или ради простого расчёта цены по прайсу, и не дублируй [ESCALATE], если условия не изменились.`
    );
  }

  const examples = parseExamplePairs(settings.examplePairs);
  if (examples.length > 0) {
    const formatted = examples
      .map((ex, i) => `Пример ${i + 1}:\nКлиент: ${ex.user}\nОтвет: ${ex.assistant}`)
      .join('\n\n');
    parts.push(
      `\nПримеры стиля ответов (ВАЖНО: это просто образцы тона и формулировок, а НЕ история текущего клиента! Никогда не упоминай факты или имена из этих примеров):\n${formatted}`
    );
  }

  if (contact) {
    const isUnverifiedPhone =
      Boolean(contact.tags?.includes('unverified-phone')) ||
      /^(?:tg:|max:)/i.test((contact.phone || '').trim());

    const cleanFirstName = extractFirstName(contact.name);
    const nameLine = cleanFirstName
      ? `Имя гостя (обращайся по имени): ${cleanFirstName}`
      : contact.name
        ? `Имя гостя НЕ определено (в профиле указано «${contact.name}» — это может быть фамилия, ФИО или ник; НИКОГДА не обращайся к гостю по фамилии или нику! Обращайся нейтрально, а при бронировании можешь естественно уточнить, как к нему обращаться).`
        : `Имя гостя неизвестно (обращайся нейтрально; при бронировании можешь вежливо уточнить имя).`;

    const hasClubCrm = Boolean(contact.notes && contact.notes.includes('[Клубная CRM]'));
    const safeTags = (contact.tags || []).filter((t) => t !== 'unverified-phone');
    const info = [
      nameLine,
      contact.phone ? `Телефон: ${contact.phone}${isUnverifiedPhone ? ' (не подтверждён)' : ''}` : null,
      safeTags.length > 0 ? `Теги: ${safeTags.join(', ')}` : null,
      contact.notes && !isUnverifiedPhone
        ? hasClubCrm
          ? `Профиль гостя из CRM клуба: ${contact.notes}`
          : `Заметки администратора: ${contact.notes}`
        : null,
    ].filter(Boolean);
    if (info.length > 0) {
      parts.push(`\nДанные о текущем госте:\n${info.join('\n')}`);
    }
    if (isUnverifiedPhone) {
      parts.push(
        `\nЗАЩИТА ПЕРСОНАЛЬНЫХ ДАННЫХ (СТРОГО):\n- Номер телефона этого гостя не подтверждён (скрыт в мессенджере или написан гостем вручную в чате).\n- НИКОГДА не называй гостю баланс, бонусы, историю визитов или персональные данные из CRM!\n- Если гость спрашивает свой баланс или бонусы — вежливо объясни, что без подтверждённого номера не можешь назвать баланс, и предложи написать с привязанного к клубному аккаунту номера или уточнить у админа на ресепшене.`
      );
    } else if (hasClubCrm) {
      parts.push(
        `\nКак использовать профиль гостя из CRM:\n- Опирайся на любимые зоны, ПК, привычное время и тариф — можешь ненавязчиво предложить его любимую зону/ПК при брони или подсказать, что у него есть бонусы на счёте (если речь зашла об оплате/скидке).\n- СТРОГО сверяй привязку ПК к зоне (например, PS - 1 / PS - 2 относятся ТОЛЬКО к PS Зоне, а PC - 36..40 к своей зоне из скобок [Зона]!). НИКОГДА не называй консоль PS внутри зоны Буткемп и наоборот.\n- Если любимый ПК в CRM расходится со старой памятью (aiMemory) — опирайся на CRM (если гость сам не назвал другой ПК в ТЕКУЩЕМ диалоге).\n- НИКОГДА не утверждай, что конкретный ПК «сейчас свободен» — ты не видишь расписание зала! Спроси, хочет ли гость, чтобы ты уточнил(а) наличие у админа на смене.\n- Если гость спрашивает свой баланс или бонусы и они указаны в «Профиль гостя из CRM клуба» выше — отвечай сразу сам(а) по этим данным (можно с мягкой формулировкой «по данным на сегодня около ...»), НЕ используй [ESCALATE] и НЕ дёргай админа ради баланса. Баланс бери ТОЛЬКО из «Профиль гостя из CRM клуба», а не из старой памяти (aiMemory).\n- НИКОГДА не цитируй сухие цифры CRM (LTV, точное количество визитов/часов, траты в баре) и не говори «у нас в базе написано» — общайся естественно, как админ, который просто хорошо помнит постоянного гостя.`
      );
    }
    const safeMemory = (contact.aiMemory || []).filter((f) => !isForbiddenMemoryFact(f));
    if (safeMemory.length > 0) {
      parts.push(
        `\nСохранённая память о текущем госте (используй эти факты естественно; цены всегда бери из актуальной Базы знаний, а баланс НИКОГДА не бери из памяти):\n- ${safeMemory.join('\n- ')}`
      );
    }
  }

  parts.push(
    '\nОтвечай от первого лица как живой администратор клуба в мессенджере. Не пиши «Как ИИ...» и не добавляй служебных префиксов. Отвечай строго по текущему диалогу с этим гостем.'
  );

  return parts.join('\n');
}

export function sanitizeAiReply(raw: string): string {
  return raw
    .replace(/\[ESCALATE(?::[^\]]*)?\]/gi, '')
    .replace(/\[NO_REPLY\]/gi, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseEscalation(
  rawReply: string,
  fallbackClientPhrase: string
): { isEscalation: boolean; questionForManager: string; clientReply: string } {
  const match = rawReply.match(/\[ESCALATE:\s*([^\]]+)\]\s*([\s\S]*)/i);
  if (!match) {
    return {
      isEscalation: false,
      questionForManager: '',
      clientReply: sanitizeAiReply(rawReply),
    };
  }
  const questionForManager = match[1].trim();
  const cleanedReply = sanitizeAiReply(match[2]);
  const clientReply =
    cleanedReply || fallbackClientPhrase || 'Секунду, уточню информацию и сразу вернусь к вам!';
  return { isEscalation: true, questionForManager, clientReply };
}

export function parseExamplePairs(raw: unknown): ExamplePair[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (item): item is ExamplePair =>
        Boolean(item) &&
        typeof item === 'object' &&
        typeof (item as ExamplePair).user === 'string' &&
        typeof (item as ExamplePair).assistant === 'string' &&
        (item as ExamplePair).user.trim().length > 0 &&
        (item as ExamplePair).assistant.trim().length > 0
    )
    .slice(0, 20);
}

export async function callLlm(
  settings: Pick<AiSettings, 'baseUrl' | 'apiKey' | 'model' | 'temperature' | 'maxTokens'>,
  messages: ChatMessage[]
): Promise<{ content: string; model: string }> {
  const apiKey = settings.apiKey?.trim();
  if (!apiKey) {
    throw new Error('Не задан API-ключ LLM (укажите его в разделе «AI-ассистент»)');
  }

  const baseUrl = (settings.baseUrl || 'https://polza.ai/api/v1').replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 45000);

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: settings.model || 'openai/gpt-4o-mini',
        messages,
        temperature: settings.temperature ?? 0.7,
        max_tokens: settings.maxTokens ?? 500,
      }),
      signal: controller.signal,
    });

    const data = (await res.json().catch(() => ({}))) as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          content?: string | Array<{ type?: string; text?: string }>;
          reasoning?: string;
          reasoning_content?: string;
        };
      }>;
      model?: string;
      error?: { message?: string } | string;
    };

    if (!res.ok) {
      const hasImages = messages.some((m) => Array.isArray(m.content));
      if (hasImages && (res.status === 400 || res.status === 422)) {
        const textOnlyMessages: ChatMessage[] = messages.map((m) => {
          if (!Array.isArray(m.content)) return m;
          const textParts = m.content
            .map((p) => (p.type === 'text' ? p.text : '[Фото от клиента]'))
            .join('\n')
            .trim();
          return { role: m.role, content: textParts || '[Фото от клиента]' };
        });
        return callLlm(settings, textOnlyMessages);
      }
      const errMsg =
        typeof data.error === 'string'
          ? data.error
          : data.error?.message || `HTTP ${res.status} от LLM API`;
      throw new Error(errMsg);
    }

    const choice = data.choices?.[0];
    const rawContent = choice?.message?.content;
    let content = '';
    if (typeof rawContent === 'string') {
      content = rawContent.trim();
    } else if (Array.isArray(rawContent)) {
      content = rawContent
        .map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .join('')
        .trim();
    }

    if (!content) {
      if (choice?.finish_reason === 'length') {
        throw new Error(
          'Модель потратила все токены на внутренние размышления. Увеличьте «Макс. токенов» (например, до 1024–2048).'
        );
      }
      throw new Error('LLM вернула пустой ответ');
    }

    return { content, model: data.model || settings.model };
  } finally {
    clearTimeout(timeout);
  }
}

const LIVE_BOOKING_INTENT_RE =
  /брон|заброн|свобод|мест|пк|комп|vip|вип|буткемп|тв|tv|ps|плойк|консол|занят|сегодня|вечер|ночь|прид[уё]|приед|продл|отмен/i;

async function fetchLiveDashAdminBookings(
  workspaceId: string,
  guestPhone?: string | null
): Promise<string | null> {
  const baseUrl = (process.env.DASHADMIN_API_URL || '').trim().replace(/\/+$/, '');
  const secret = (process.env.DASHCHAT_INTEGRATION_SECRET || '').trim();
  if (!baseUrl || !secret) return null;

  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { externalRef: true },
  });
  const m = workspace?.externalRef?.match(/^dashadmin:club:(\d+)$/);
  if (!m) return null;
  const clubId = m[1];

  const qs = guestPhone ? `?phone=${encodeURIComponent(guestPhone)}` : '';
  const url = `${baseUrl}/api/clubs/${clubId}/marketing/langame-bookings${qs}`;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-Master-Secret': secret },
      signal: AbortSignal.timeout(4500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      ok?: boolean;
      configured?: boolean;
      formattedContext?: string;
    };
    if (data?.ok && data?.configured && data?.formattedContext) {
      return data.formattedContext;
    }
    return null;
  } catch {
    return null;
  }
}

const BALANCE_INTENT_RE = /баланс|сч[её]т|бонус|сколько\s+(?:у\s+меня|осталось|денег|руб)/i;

async function fetchDashAdminGuestCrm(
  workspaceId: string,
  guestPhone: string
): Promise<{ note?: string; cleanName?: string } | null> {
  const baseUrl = (process.env.DASHADMIN_API_URL || '').trim().replace(/\/+$/, '');
  const secret = (process.env.DASHCHAT_INTEGRATION_SECRET || '').trim();
  if (!baseUrl || !secret || !guestPhone) return null;

  const workspace = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: { externalRef: true },
  });
  const m = workspace?.externalRef?.match(/^dashadmin:club:(\d+)$/);
  if (!m) return null;
  const clubId = m[1];

  const url = `${baseUrl}/api/clubs/${clubId}/messenger/guest-card?phone=${encodeURIComponent(guestPhone)}&skipLiveBookings=1`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-Master-Secret': secret },
      signal: AbortSignal.timeout(3500),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      found?: boolean;
      note?: string;
      cleanName?: string;
    };
    if (data?.found && data?.note) {
      return { note: data.note, cleanName: data.cleanName };
    }
    return null;
  } catch {
    return null;
  }
}

export async function generateConversationReply(
  workspaceId: string,
  conversationId: string,
  options?: { allowEscalation?: boolean; managerNote?: string; followUpPrompt?: string }
): Promise<string> {
  const settings = await getOrCreateAiSettings(workspaceId);
  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true },
  });
  if (!conversation) {
    throw new Error('Диалог не найден');
  }

  const limit = Math.max(2, Math.min(200, settings.historyLimit || 12));
  const recentMessages = await prisma.message.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });
  recentMessages.reverse();

  const lastIncomingTexts = recentMessages
    .filter((m) => m.direction === MessageDirection.INCOMING && m.body)
    .slice(-2)
    .map((m) => m.body || '')
    .join(' ');

  // On-demand DB-only CRM refresh from DashAdmin (no MCP call!) if verified guest has no CRM note yet
  // or asks about balance/bonuses and local cached note is older than 5 minutes.
  const contact = conversation.contact;
  if (contact && contact.phone) {
    const digits = contact.phone.replace(/\D/g, '');
    const isVerifiedRu =
      !(contact.tags || []).includes('unverified-phone') &&
      ((digits.length === 11 && (digits.startsWith('79') || digits.startsWith('89'))) ||
        (digits.length === 10 && digits.startsWith('9')));
    const hasCrm = Boolean(contact.notes && contact.notes.includes('[Клубная CRM]'));
    const isStale = Date.now() - new Date(contact.updatedAt).getTime() > 5 * 60_000;
    const asksBalance = Boolean(lastIncomingTexts && BALANCE_INTENT_RE.test(lastIncomingTexts));

    if (isVerifiedRu && (!hasCrm || (asksBalance && isStale))) {
      const freshCrm = await fetchDashAdminGuestCrm(workspaceId, contact.phone);
      if (freshCrm?.note) {
        const shouldFixName =
          Boolean(freshCrm.cleanName) &&
          (!contact.name || contact.name.length < 2 || !/[а-яёА-ЯЁ]/.test(contact.name));
        await prisma.contact
          .update({
            where: { id: contact.id },
            data: {
              notes: freshCrm.note,
              ...(shouldFixName && freshCrm.cleanName ? { name: freshCrm.cleanName } : {}),
            },
          })
          .catch(() => {});
        contact.notes = freshCrm.note;
        if (shouldFixName && freshCrm.cleanName) contact.name = freshCrm.cleanName;
      }
    }
  }

  const pendingEscs = await prisma.aiEscalation.findMany({
    where: { conversationId: conversation.id, status: 'PENDING' },
    orderBy: { createdAt: 'desc' },
    take: 5,
    select: { questionForManager: true },
  });

  let systemContent = buildSystemPrompt(settings, conversation.contact, {
    allowEscalation: options?.allowEscalation,
    pendingEscalations: pendingEscs.map((e) => e.questionForManager),
  });

  // On-demand live bookings lookup from DashAdmin -> LANGAME MCP when guest asks about bookings/seats
  if (lastIncomingTexts && LIVE_BOOKING_INTENT_RE.test(lastIncomingTexts)) {
    const liveBookingsCtx = await fetchLiveDashAdminBookings(
      workspaceId,
      conversation.contact?.phone
    );
    if (liveBookingsCtx) {
      systemContent +=
        `\n\nЖИВЫЕ ДАННЫЕ ПО БРОНЯМ ИЗ LANGAME (запрошено прямо сейчас в момент вопроса гостя):\n` +
        `${liveBookingsCtx}\n` +
        `Используй эти актуальные данные, если гость спрашивает про свою бронь или занятость конкретных мест. ` +
        `ВАЖНО: ты можешь только СМОТРЕТЬ брони — если гость просит СОЗДАТЬ, ПЕРЕНЕСТИ или ОТМЕНИТЬ бронь, обязательно передай админу через [ESCALATE].`;
    }
  }

  // Broadcast context: if we recently sent this guest a campaign message (last 7 days),
  // remind the AI of the exact offer/promo so it answers smoothly when the guest replies.
  try {
    const sevenDaysAgo = new Date(Date.now() - 7 * 86_400_000);
    const recentRec = await prisma.campaignRecipient.findFirst({
      where: {
        contactId: conversation.contact.id,
        status: { in: ['SENT', 'QUEUED'] },
        updatedAt: { gte: sevenDaysAgo },
      },
      orderBy: { updatedAt: 'desc' },
      include: { campaign: { select: { name: true, template: true } } },
    });
    if (recentRec?.campaign) {
      const sentBody = (recentRec.customText || recentRec.campaign.template || '').trim().slice(0, 400);
      if (sentBody) {
        systemContent +=
          `\n\nКОНТЕКСТ ПОСЛЕДНЕЙ РАССЫЛКИ ЭТОМУ ГОСТЮ (кампания «${recentRec.campaign.name}»):\n` +
          `Мы недавно отправили гостю это сообщение: «${sentBody}».\n` +
          `Если гость отвечает на это предложение или спрашивает про промокод/бонус — продолжай диалог в этом же контексте и подтверждай условия из текста рассылки.`;
      }
    }
  } catch {
    // non-fatal
  }

  if (options?.managerNote) {
    systemContent += `\n\nВАЖНОЕ УТОЧНЕНИЕ ОТ АДМИНИСТРАТОРА КЛУБА В ЗАЛЕ (только что получил(а) эту информацию, теперь красиво и естественно вернись к гостю с этим ответом, НИКОГДА не пиши тег [ESCALATE] и НЕ называй админа «мастером»):\n${options.managerNote}\nСТРОГО: в этом сообщении ты НЕ отправляешь новый запрос админу — поэтому НЕ пиши «сейчас уточню другие машины/места». Если место занято, просто сообщи об этом и спроси гостя, какой другой вариант или время ему подобрать.`;
  }

  if (options?.followUpPrompt) {
    systemContent += `\n\nЗАДАЧА АВТОДОЖИМА (НЕ используй тег [ESCALATE]):\n${options.followUpPrompt}`;
  }

  const llmMessages: ChatMessage[] = [{ role: 'system', content: systemContent }];

  // Attach up to 3 most recent incoming images when visionEnabled is true
  const imageMsgIds = new Set<string>();
  if (settings.visionEnabled) {
    for (let i = recentMessages.length - 1; i >= 0 && imageMsgIds.size < 3; i--) {
      const m = recentMessages[i];
      if (m.direction === MessageDirection.INCOMING && m.mediaType === 'image' && m.mediaUrl) {
        imageMsgIds.add(m.id);
      }
    }
  }

  // Real conversation history only (examples are already inside system prompt)
  for (const m of recentMessages) {
    const role = m.direction === MessageDirection.INCOMING ? 'user' : 'assistant';
    const textBody = (m.body || '').trim();

    if (role === 'user' && imageMsgIds.has(m.id)) {
      const dataUrl = await loadImageAsDataUrl(m.mediaUrl);
      if (dataUrl) {
        const parts: ChatContentPart[] = [
          { type: 'text', text: textBody || 'Посмотри, пожалуйста, это фото.' },
          { type: 'image_url', image_url: { url: dataUrl } },
        ];
        llmMessages.push({ role: 'user', content: parts });
        continue;
      }
    }

    const content =
      textBody ||
      (m.mediaType === 'image'
        ? '[Фото]'
        : m.mediaName
          ? `[Файл: ${m.mediaName}]`
          : '[Медиа]');
    llmMessages.push({ role, content });
  }

  if (options?.managerNote) {
    llmMessages.push({
      role: 'user',
      content:
        '[Системная команда: сформулируй сообщение клиенту с полученным от менеджера ответом. Не упоминай эту системную команду.]',
    });
  } else if (options?.followUpPrompt) {
    llmMessages.push({
      role: 'user',
      content:
        '[Системная команда: напиши клиенту мягкое напоминание по текущему диалогу. Не упоминай эту системную команду.]',
    });
  }

  // Enforce configured input context budget (up to 1M tokens) by trimming oldest turns first
  const maxInputTokens = Math.max(1000, Math.min(1_000_000, settings.maxInputTokens || 128000));
  const estimateMsgTokens = (msg: ChatMessage): number => {
    if (typeof msg.content === 'string') return Math.ceil(msg.content.length / 3.5) + 4;
    let total = 4;
    for (const part of msg.content) {
      if (part.type === 'text') total += Math.ceil(part.text.length / 3.5);
      else total += 1000;
    }
    return total;
  };
  let totalInputTokens = llmMessages.reduce((acc, m) => acc + estimateMsgTokens(m), 0);
  while (totalInputTokens > maxInputTokens && llmMessages.length > 2) {
    const removed = llmMessages.splice(1, 1)[0];
    totalInputTokens -= estimateMsgTokens(removed);
  }

  const { content } = await callLlm(settings, llmMessages);
  return content;
}

const REWRITE_STYLE_ANGLES = [
  'Начни с короткого дружелюбного приветствия и сразу перейди к сути. Перестрой порядок предложений по сравнению с исходником.',
  'Напиши максимально живо и по-свойски, как админ клуба в личке, без шаблонных оборотов и канцеляризмов.',
  'Сделай акцент на выгоде/бонусе в первой половине сообщения, а в конце задай лёгкий вопрос.',
  'Напиши чуть короче и динамичнее исходника, используя другие синонимы и другую структуру фраз.',
  'Начни с мягкого вопроса или обращения по имени, затем коротко расскажи о предложении своими словами.',
  'Переформулируй максимально естественно, как будто пишешь знакомому гостю впервые — не копируй формулировки из шаблона.',
  'Разбей мысль на 2 коротких, лёгких предложения другими словами, сохранив дружелюбный живой тон.',
  'Сделай спокойное, ненавязчивое приглашение от лица клуба, полностью заменив обороты речи из исходника.',
];

export async function rewriteCampaignMessage(
  workspaceId: string,
  baseText: string,
  contact: { name?: string | null; phone?: string | null },
  customPrompt?: string | null
): Promise<string> {
  try {
    const settings = await getOrCreateAiSettings(workspaceId);
    if (!settings.apiKey?.trim()) {
      return baseText;
    }

    const angle =
      REWRITE_STYLE_ANGLES[Math.floor(Math.random() * REWRITE_STYLE_ANGLES.length)];

    const instruction =
      customPrompt?.trim() ||
      settings.campaignRewritePrompt ||
      'Перефразируй сообщение естественно и дружелюбно, сохранив смысл, цифры и ссылки. Верни только готовый текст.';

    const { content } = await callLlm(
      { ...settings, temperature: Math.max(0.95, settings.temperature) },
      [
        {
          role: 'system',
          content:
            `${instruction}\n` +
            `ВАЖНО ДЛЯ АНТИСПАМА: обязательно перестрой структуру предложений и используй другие формулировки — НЕ копируй дословно фразы из исходника (заменить 1 слово недостаточно). ` +
            `При этом строго сохрани ВСЕ факты: имя гостя, название/адрес клуба, точные суммы/бонусы, промокод и условия. Верни ТОЛЬКО готовый текст сообщения без кавычек и пояснений.\n` +
            `Стиль для этого сообщения: ${angle}\n` +
            `Твоё имя: ${settings.assistantName}. Тон: ${TONE_INSTRUCTIONS[settings.tone] || ''}` +
            (contact.name ? `\nИмя получателя: ${contact.name}` : ''),
        },
        {
          role: 'user',
          content: `Исходный текст рассылки (перепиши своими словами):\n${baseText}`,
        },
      ]
    );
    const cleaned = (content || '').trim().replace(/^["«]|["»]$/g, '').trim();
    return cleaned || baseText;
  } catch (err) {
    console.error('[ai] Campaign rewrite failed, falling back to original text:', err);
    return baseText;
  }
}

// Per-conversation debounce buffer so rapid sequential client messages are glued together
const pendingDebounces = new Map<string, { timer: NodeJS.Timeout; texts: string[] }>();

export function cancelPendingAiReply(conversationId: string) {
  const entry = pendingDebounces.get(conversationId);
  if (entry) {
    clearTimeout(entry.timer);
    pendingDebounces.delete(conversationId);
  }
}

export function splitIntoBubbles(text: string, enabled: boolean): string[] {
  const clean = text.trim();
  if (!clean) return [];
  if (!enabled || clean.length < 160) return [clean];

  // 1. Prefer explicit paragraph splits
  const paragraphs = clean
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (paragraphs.length >= 2 && paragraphs.length <= 3) {
    return paragraphs;
  }
  if (paragraphs.length > 3) {
    return [paragraphs[0], paragraphs[1], paragraphs.slice(2).join('\n\n')];
  }

  // 2. Otherwise split long single paragraph into 2 natural chunks on sentence boundaries
  const sentences = clean.match(/[^.!?…]+[.!?…]+(?:\s|$)|[^.!?…]+$/g)?.map((s) => s.trim()).filter(Boolean) || [clean];
  if (sentences.length < 2) return [clean];

  const mid = Math.ceil(sentences.length / 2);
  const first = sentences.slice(0, mid).join(' ').trim();
  const second = sentences.slice(mid).join(' ').trim();
  if (first.length < 30 || second.length < 30) return [clean];
  return [first, second];
}

async function sendAiBubblesWithTyping(
  workspaceId: string,
  conversationId: string,
  fullText: string,
  splitEnabled: boolean,
  options?: { checkAiEnabled?: boolean }
) {
  const bubbles = splitIntoBubbles(fullText, splitEnabled);
  try {
    for (let i = 0; i < bubbles.length; i++) {
      const chunk = bubbles[i];
      const conv = await prisma.conversation.findFirst({
        where: { id: conversationId, workspaceId },
        include: { contact: true, account: true },
      });
      if (!conv) return;
      if (options?.checkAiEnabled && conv.aiEnabled === false) return;

      // Realistic human typing duration (~4.8..6.8 chars/sec + reading pause, clamped 2..25 sec)
      const charsPerSec = 4.8 + Math.random() * 2.0;
      const basePause = 1.2 + Math.random() * 1.1;
      const typingSec = Math.round(Math.max(2, Math.min(25, chunk.length / charsPerSec + basePause)));

      await setAiTypingState(workspaceId, conversationId, true, typingSec + 5);

      await sendWorkerCommand(conv.channel, {
        type: 'chat.typing',
        accountId: conv.accountId,
        workspaceId,
        payload: {
          phone: conv.contact.phone,
          waJid: conv.contact.waJid,
          tgUserId: conv.contact.tgUserId,
          maxUserId: conv.contact.maxUserId,
          durationSec: typingSec,
        },
      });

      await new Promise((resolve) => setTimeout(resolve, typingSec * 1000));

      // If the guest sent a newer message while we were "typing", abort this stale reply
      if (pendingDebounces.has(conversationId)) return;

      const stillActive = await prisma.conversation.findFirst({
        where: { id: conversationId, workspaceId },
        include: { contact: true, account: true },
      });
      if (!stillActive) return;
      if (options?.checkAiEnabled && stillActive.aiEnabled === false) return;

      await sendAiMessage(workspaceId, stillActive, chunk);

      // Small natural pause between consecutive bubbles
      if (i < bubbles.length - 1) {
        await new Promise((resolve) => setTimeout(resolve, 900 + Math.floor(Math.random() * 700)));
      }
    }
  } finally {
    await setAiTypingState(workspaceId, conversationId, false);
  }
}

/**
 * Called asynchronously after an incoming message is saved.
 * Uses a per-conversation debounce buffer to glue sequential messages from the client,
 * then updates client memory/tags, handles handoff keywords, generates the reply (or escalation),
 * shows realistic "typing...", and sends 1–3 natural bubbles.
 */
export async function triggerAutoReplyIfEnabled(
  workspaceId: string,
  conversationId: string,
  incomingText: string
) {
  try {
    const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
    if (!settings || !settings.apiKey?.trim()) {
      return;
    }

    const existing = pendingDebounces.get(conversationId);
    const texts = existing ? [...existing.texts, incomingText] : [incomingText];
    if (existing) {
      clearTimeout(existing.timer);
    }

    const debounceMs = Math.max(0, Math.min(30, settings.debounceSec ?? 5)) * 1000;

    const timer = setTimeout(() => {
      pendingDebounces.delete(conversationId);
      const combinedIncoming = texts.filter(Boolean).join('\n').trim() || incomingText;
      processBufferedIncomingMessage(workspaceId, conversationId, combinedIncoming).catch((err) =>
        console.error('[ai] processBufferedIncomingMessage failed:', err)
      );
    }, debounceMs);

    pendingDebounces.set(conversationId, { timer, texts });
  } catch (err) {
    console.error('[ai] triggerAutoReplyIfEnabled error:', err);
  }
}

const RU_MOBILE_IN_TEXT_RE =
  /(?:^|[^\d])(?:\+?7|8)?[\s()-]*(9\d{2})[\s()-]*(\d{3})[\s()-]*(\d{2})[\s()-]*(\d{2})(?!\d)/;

export function extractRussianPhoneFromText(text?: string | null): string | null {
  const body = (text || '').trim();
  if (!body) return null;
  const m = body.match(RU_MOBILE_IN_TEXT_RE);
  if (!m) return null;
  return `+7${m[1]}${m[2]}${m[3]}${m[4]}`;
}

function isRealRuMobile(phone?: string | null): boolean {
  return /^\+79\d{9}$/.test((phone || '').trim());
}

/**
 * If a guest writes from Telegram/MAX with a hidden/synthetic phone (e.g. tg:7546485828)
 * and mentions a phone number in chat (e.g. "Аккаунт 9019001155" or "+7 996 305-88-14"),
 * record it safely as an unverified phone so the admin sees it in escalations,
 * WITHOUT exposing another guest's private CRM balance/bonuses/history to an unverified chat.
 */
async function tryLinkContactByMentionedPhone(
  workspaceId: string,
  conversationId: string,
  incomingText: string
): Promise<boolean> {
  const mentionedPhone = extractRussianPhoneFromText(incomingText);
  if (!mentionedPhone) return false;

  const conv = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true },
  });
  if (!conv || !conv.contact) return false;

  const current = conv.contact;
  if (current.phone === mentionedPhone) return false;

  // Already has a verified real mobile phone — never overwrite it from free-form text
  if (isRealRuMobile(current.phone) && !current.tags?.includes('unverified-phone')) {
    return false;
  }

  const nextTags = Array.from(new Set([...(current.tags || []), 'unverified-phone'])).slice(0, 30);
  const existingTarget = await prisma.contact.findUnique({
    where: { workspaceId_phone: { workspaceId, phone: mentionedPhone } },
    select: { id: true, phone: true },
  });

  if (existingTarget && existingTarget.id !== current.id) {
    // Do NOT hijack or expose existingTarget's private CRM profile to an unverified TG/MAX chat.
    // Just save the self-reported phone into memory so the admin sees it on booking/escalation.
    const filteredMem = (current.aiMemory || []).filter(
      (f) => !/^телефон \(указан в чате\):/i.test(f) && !isForbiddenMemoryFact(f)
    );
    const nextMemory = [...filteredMem, `Телефон (указан в чате): ${mentionedPhone}`].slice(0, 10);
    await prisma.contact.update({
      where: { id: current.id },
      data: {
        tags: nextTags,
        aiMemory: nextMemory,
      },
    });
    console.log(
      `[ai] Recorded unverified self-reported phone ${mentionedPhone} on ${current.phone} (conv=${conv.id})`
    );
    return true;
  }

  // No existing CRM contact with that phone yet — replace synthetic phone (tg:.../max:...) and mark unverified-phone
  if (!isRealRuMobile(current.phone)) {
    await prisma.contact.update({
      where: { id: current.id },
      data: {
        phone: mentionedPhone,
        tags: nextTags,
      },
    });
    console.log(
      `[ai] Updated synthetic contact phone ${current.phone} -> ${mentionedPhone} [unverified-phone] (conv=${conv.id})`
    );
    return true;
  }

  return false;
}

async function processBufferedIncomingMessage(
  workspaceId: string,
  conversationId: string,
  combinedIncomingText: string
) {
  const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
  if (!settings || !settings.apiKey?.trim()) return;

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true, account: true },
  });
  if (!conversation) return;

  // NEVER reply to MAX/TG/WA system or security accounts or other bots' autoresponders
  if (isSystemOrServiceMessage(conversation.contact, combinedIncomingText)) {
    if (conversation.aiEnabled !== false) {
      await prisma.conversation.update({
        where: { id: conversation.id },
        data: { aiEnabled: false },
      });
    }
    console.warn(
      `[ai] Skipped system/service message in conv=${conversation.id} (contact=${conversation.contact.name || conversation.contact.phone})`
    );
    return;
  }

  // Stop AI & follow-ups immediately on explicit opt-out or hostile profanity
  if (isHostileOrOptOutMessage(combinedIncomingText)) {
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { aiEnabled: false },
    });
    console.warn(`[ai] Paused AI due to opt-out/hostile message in conv=${conversation.id}`);
    return;
  }

  // 0. If guest with hidden TG/MAX phone shared their phone number, save it safely (unverified)
  try {
    await tryLinkContactByMentionedPhone(workspaceId, conversationId, combinedIncomingText);
  } catch (err) {
    console.error('[ai] tryLinkContactByMentionedPhone error:', err);
  }

  // 1. Update client memory & auto-tags in background once per glued batch
  if (settings.memoryEnabled || settings.autoTagsEnabled) {
    extractClientMemory(workspaceId, conversationId).catch((err) =>
      console.error('[ai] extractClientMemory error:', err)
    );
  }

  if (!settings.autoReplyEnabled) return;

  // Respect per-conversation toggle (false = paused by operator)
  if (conversation.aiEnabled === false) return;
  if (conversation.aiEnabled !== true && !settings.autoReplyChannels.includes(conversation.channel)) {
    return;
  }

  // Check handoff keywords
  const lower = combinedIncomingText.toLowerCase();
  const matchedKeyword = (settings.handoffKeywords || []).find(
    (kw) => kw.trim().length > 0 && lower.includes(kw.trim().toLowerCase())
  );

  if (matchedKeyword) {
    await prisma.conversation.update({
      where: { id: conversation.id },
      data: { aiEnabled: false },
    });
    if (settings.handoffPhrase?.trim()) {
      await sendAiMessage(workspaceId, conversation, settings.handoffPhrase.trim());
    }
    return;
  }

  // If we already have an open escalation waiting for an admin and the guest just sent "ок / лады / жду",
  // stay naturally silent like a human instead of repeating "Секунду, уточню..."
  if (isShortAckMessage(combinedIncomingText)) {
    const openEsc = await prisma.aiEscalation.findFirst({
      where: { conversationId: conversation.id, status: 'PENDING' },
      select: { id: true },
    });
    if (openEsc) {
      return;
    }
  }

  // Initial "reading" pause before starting to type
  const minSec = Math.max(1, settings.replyDelayMinSec || 2);
  const maxSec = Math.max(minSec, settings.replyDelayMaxSec || 5);
  const readDelayMs = Math.floor((minSec + Math.random() * (maxSec - minSec)) * 1000);
  await new Promise((resolve) => setTimeout(resolve, readDelayMs));

  // If client sent another message during readDelayMs, let the newer batch handle it
  if (pendingDebounces.has(conversationId)) return;

  const freshConv = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true, account: true },
  });
  if (!freshConv || freshConv.aiEnabled === false) return;

  await setAiTypingState(workspaceId, conversationId, true, 15);
  let rawReply = '';
  try {
    rawReply = await generateConversationReply(workspaceId, conversationId, {
      allowEscalation: settings.escalationEnabled,
    });
  } catch (err) {
    await setAiTypingState(workspaceId, conversationId, false);
    throw err;
  }
  if (!rawReply || /^\s*\[NO_REPLY\]\s*$/i.test(rawReply) || rawReply.includes('[NO_REPLY]')) {
    await setAiTypingState(workspaceId, conversationId, false);
    return;
  }

  const parsed = parseEscalation(rawReply, settings.escalationClientPhrase);
  let replyText = parsed.clientReply;

  // Hard guardrail: NEVER allow AI to confirm/record a booking without explicit admin confirmation
  if (!parsed.isEscalation && settings.escalationEnabled && looksLikeBookingConfirmation(replyText)) {
    const recentAdminConfirm = await prisma.aiEscalation.findFirst({
      where: {
        conversationId: freshConv.id,
        status: 'ANSWERED',
        answeredAt: { gte: new Date(Date.now() - 10 * 60_000) },
      },
      select: { id: true },
    });
    if (!recentAdminConfirm) {
      console.warn(
        `[ai] Blocked unconfirmed booking claim in conv=${freshConv.id}; converting to escalation`
      );
      parsed.isEscalation = true;
      parsed.questionForManager = `Гость просит оформить/подтвердить бронь — проверьте наличие и подтвердите: «${combinedIncomingText.slice(0, 220)}»`;
      replyText =
        settings.escalationClientPhrase?.trim() ||
        'Секунду, уточню у админа в зале и сразу подтвержу бронь!';
    }
  }

  if (parsed.isEscalation) {
    // Check for recent pending escalation:
    // - If identical question within 90s -> skip duplicate
    // - If guest changed conditions (new time/zone/PC) -> dismiss old pending escalation and create updated one
    const recentEsc = await prisma.aiEscalation.findFirst({
      where: {
        conversationId: freshConv.id,
        status: 'PENDING',
        createdAt: { gte: new Date(Date.now() - 10 * 60_000) },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, questionForManager: true, createdAt: true },
    });

    if (recentEsc) {
      const prevNorm = recentEsc.questionForManager.toLowerCase().replace(/\s+/g, ' ').trim();
      const nextNorm = parsed.questionForManager.toLowerCase().replace(/\s+/g, ' ').trim();
      const ageMs = Date.now() - recentEsc.createdAt.getTime();
      if (prevNorm === nextNorm || ageMs < 20_000) {
        await setAiTypingState(workspaceId, conversationId, false);
        return;
      }
      await prisma.aiEscalation.update({
        where: { id: recentEsc.id },
        data: { status: 'DISMISSED' },
      });
    }

    const escalation = await prisma.aiEscalation.create({
      data: {
        workspaceId,
        conversationId: freshConv.id,
        clientMessage: combinedIncomingText,
        questionForManager: parsed.questionForManager,
      },
      include: {
        conversation: {
          include: {
            contact: true,
            account: { select: { id: true, label: true, channel: true } },
          },
        },
      },
    });
    emitToWorkspace(workspaceId, 'escalation:new', escalation);

    // Notify manager in Telegram and/or MAX if configured
    notifyManagerTelegramEscalation({
      botToken: settings.tgNotifyBotToken,
      chatId: settings.tgNotifyChatId,
      escalationId: escalation.id,
      contactName: freshConv.contact.name,
      contactPhone: freshConv.contact.phone,
      channel: freshConv.channel,
      clientMessage: combinedIncomingText,
      questionForManager: parsed.questionForManager,
      aiMemory: freshConv.contact.aiMemory,
    }).catch((err) => console.error('[ai] TG notify error:', err));

    notifyManagerMaxEscalation({
      chatId: settings.maxNotifyChatId,
      escalationId: escalation.id,
      contactName: freshConv.contact.name,
      contactPhone: freshConv.contact.phone,
      channel: freshConv.channel,
      clientMessage: combinedIncomingText,
      questionForManager: parsed.questionForManager,
      aiMemory: freshConv.contact.aiMemory,
    }).catch((err) => console.error('[ai] MAX notify error:', err));
  }

  if (!replyText) {
    await setAiTypingState(workspaceId, conversationId, false);
    return;
  }

  await sendAiBubblesWithTyping(
    workspaceId,
    conversationId,
    replyText,
    settings.splitLongReplies && !parsed.isEscalation,
    { checkAiEnabled: true }
  );
}

export async function resolveEscalationWithAi(
  workspaceId: string,
  escalationId: string,
  managerAnswer: string
) {
  const settings = await getOrCreateAiSettings(workspaceId);
  const escalation = await prisma.aiEscalation.findFirst({
    where: { id: escalationId, workspaceId },
    include: {
      conversation: {
        include: {
          contact: true,
          account: true,
        },
      },
    },
  });
  if (!escalation) {
    throw new Error('Запрос на уточнение не найден');
  }

  const rawReplyText = await generateConversationReply(workspaceId, escalation.conversationId, {
    allowEscalation: false,
    managerNote: `Твой вопрос менеджеру был: "${escalation.questionForManager}".\nОтвет менеджера: "${managerAnswer}"`,
  });
  const replyText = sanitizeAiReply(rawReplyText) || managerAnswer.trim();

  const updated = await prisma.aiEscalation.update({
    where: { id: escalation.id },
    data: {
      status: 'ANSWERED',
      managerAnswer,
      aiFinalReply: replyText,
      answeredAt: new Date(),
    },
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

  // Deliver reply in natural bubbles with typing indicator in background
  sendAiBubblesWithTyping(
    workspaceId,
    escalation.conversationId,
    replyText,
    settings.splitLongReplies,
    { checkAiEnabled: false }
  ).catch((err) => console.error('[ai] Failed to deliver escalation follow-up:', err));

  return updated;
}

export async function extractClientMemory(workspaceId: string, conversationId: string) {
  const settings = await prisma.aiSettings.findUnique({ where: { workspaceId } });
  if (!settings || (!settings.memoryEnabled && !settings.autoTagsEnabled) || !settings.apiKey?.trim()) {
    return;
  }

  const conversation = await prisma.conversation.findFirst({
    where: { id: conversationId, workspaceId },
    include: { contact: true },
  });
  if (!conversation) return;

  const recent = await prisma.message.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: 'desc' },
    take: 8,
  });
  recent.reverse();
  if (recent.length === 0) return;

  const dialogText = recent
    .map((m) => `${m.direction === MessageDirection.INCOMING ? 'Клиент' : 'Менеджер'}: ${m.body || '[Медиа]'}`)
    .join('\n');

  const existingMemory = conversation.contact.aiMemory || [];
  const existingTags = conversation.contact.tags || [];
  const allowedAutoTags = settings.autoTagsEnabled ? settings.autoTagsList || [] : [];

  const { content } = await callLlm(
    {
      baseUrl: settings.baseUrl,
      apiKey: settings.apiKey,
      model: settings.model,
      temperature: 0.1,
      maxTokens: 1024,
    },
    [
      {
        role: 'system',
        content:
          `Ты модуль структурированной CRM-карточки гостя компьютерного клуба. Заполняй и обновляй только сухие постоянные данные о САМОМ ГОСТЕ в формате «Поле: Значение».\n` +
          (settings.memoryEnabled
            ? `Что нужно сохранять: ${settings.memoryInstructions}\nТекущие поля карточки: ${JSON.stringify(existingMemory)}\n`
            : '') +
          (allowedAutoTags.length > 0
            ? `Доступные авто-теги стадии/интереса: ${JSON.stringify(allowedAutoTags)}\nТекущие теги клиента: ${JSON.stringify(existingTags)}\n`
            : '') +
          `Верни ТОЛЬКО валидный JSON без пояснений и markdown-обёрток:\n` +
          `{"name": "Имя гостя или null", "facts": ["Зона: Буткемп ПРО", "ПК: 22", "Игра: CS2", "Бронь: Пятница 20:00"], "tags": ["тег1"]}\n` +
          `СТРОГИЕ ПРАВИЛА:\n` +
          `1. Каждый элемент в "facts" ОБЯЗАТЕЛЬНО пиши строго в формате "Короткий ключ: короткое значение" (например: "Зона: ...", "ПК: ...", "Игра: ...", "Бронь: ...", "Предпочтения: ...").\n` +
          `2. НИКОГДА не сохраняй прайс, цены, тарифы, БАЛАНС, БОНУСЫ или состояние счёта (например «Цена: 125 ₽/ч», «Баланс: 413773 ₽» — баланс постоянно меняется, его НЕЛЬЗЯ хранить в памяти! Удаляй такие старые поля).\n` +
          `3. НИКОГДА не сохраняй временные действия, вопросы или пересказ диалога вроде «Клиент уточняет...», «Клиент спрашивает...».\n` +
          `4. В "name" возвращай ТОЛЬКО настоящее личное имя (например «Андрей», «Дима»), если гость сам назвал его в диалоге; НЕ возвращай фамилию, никнейм или пустое значение.\n` +
          `5. Максимум 10 коротких полей. Заменяй старое значение по тому же ключу без дублей.\n` +
          `6. В "tags" выбирай ТОЛЬКО теги из списка доступных авто-тегов (0–3 самых точных текущих тега).\n` +
          `7. НИКОГДА не сохраняй «Бронь: ...», если гость только спросил о ней, админ ещё проверяет или в брони отказали (занято / не выйдет). Сохраняй «Бронь: ...» ТОЛЬКО когда бронь явно подтверждена, и указывай точную дату (например «Бронь: 20.12 20:00»), а НЕ «Сегодня» или «Завтра»! Если ранее записанная бронь отменена или прошла — обязательно удали её из "facts".`,
      },
      { role: 'user', content: dialogText },
    ]
  );

  const jsonMatch = content.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return;

  const parsed = JSON.parse(jsonMatch[0]) as {
    name?: string | null;
    facts?: unknown;
    tags?: unknown;
  };

  let nextFacts = existingMemory.filter((f) => !isForbiddenMemoryFact(f));
  if (settings.memoryEnabled && Array.isArray(parsed.facts)) {
    const byKey = new Map<string, string>();
    for (const raw of parsed.facts) {
      if (typeof raw !== 'string') continue;
      const clean = raw.trim();
      if (!clean) continue;
      // Never persist club pricing, balances, or bonuses into per-guest memory
      if (isForbiddenMemoryFact(clean)) continue;
      const colonIdx = clean.indexOf(':');
      const dedupeKey =
        colonIdx > 0 ? clean.slice(0, colonIdx).trim().toLowerCase() : clean.toLowerCase();
      byKey.set(dedupeKey, clean);
    }
    nextFacts = Array.from(byKey.values()).slice(0, 10);
  }

  // Merge AI auto-tags while preserving custom manual tags not in autoTagsList
  let nextTags = existingTags;
  if (allowedAutoTags.length > 0 && Array.isArray(parsed.tags)) {
    const allowedLower = new Set(allowedAutoTags.map((t) => t.toLowerCase()));
    const manualTags = existingTags.filter((t) => !allowedLower.has(t.toLowerCase()));
    const aiSelected = parsed.tags
      .filter((t): t is string => typeof t === 'string' && allowedLower.has(t.trim().toLowerCase()))
      .map((t) => {
        const canonical = allowedAutoTags.find((a) => a.toLowerCase() === t.trim().toLowerCase());
        return canonical || t.trim();
      })
      .slice(0, 3);
    nextTags = Array.from(new Set([...manualTags, ...aiSelected]));
  }

  const extractedName =
    typeof parsed.name === 'string' ? extractFirstName(parsed.name) : null;
  const currentHasCleanName = Boolean(extractFirstName(conversation.contact.name));

  const updatedContact = await prisma.contact.update({
    where: { id: conversation.contact.id },
    data: {
      ...(settings.memoryEnabled ? { aiMemory: nextFacts } : {}),
      ...(allowedAutoTags.length > 0 ? { tags: nextTags } : {}),
      ...(!currentHasCleanName && extractedName ? { name: extractedName } : {}),
    },
  });

  emitToWorkspace(workspaceId, 'contact:updated', updatedContact);
}

async function sendAiMessage(
  workspaceId: string,
  conversation: {
    id: string;
    accountId: string;
    channel: 'WHATSAPP' | 'TELEGRAM' | 'MAX';
    contact: { phone: string; waJid: string | null; tgUserId: string | null; maxUserId: string | null };
  },
  body: string
) {
  const now = new Date();
  const message = await prisma.message.create({
    data: {
      conversationId: conversation.id,
      accountId: conversation.accountId,
      direction: MessageDirection.OUTGOING,
      body,
      status: MessageStatus.PENDING,
    },
  });

  const updatedConversation = await prisma.conversation.update({
    where: { id: conversation.id },
    data: {
      lastMessage: body.slice(0, 200),
      lastMessageAt: now,
      lastOutgoingAt: now,
    },
    include: {
      contact: true,
      account: { select: { id: true, label: true, channel: true, phone: true, status: true } },
    },
  });

  emitToWorkspace(workspaceId, 'message:new', { conversation: updatedConversation, message });

  await sendWorkerCommand(conversation.channel, {
    type: 'message.send',
    accountId: conversation.accountId,
    workspaceId,
    payload: {
      messageId: message.id,
      phone: conversation.contact.phone,
      waJid: conversation.contact.waJid,
      tgUserId: conversation.contact.tgUserId,
      maxUserId: conversation.contact.maxUserId,
      body,
    },
  });
}

export function startAiFollowUpWorker() {
  let running = false;

  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const enabledWorkspaces = await prisma.aiSettings.findMany({
        where: {
          autoReplyEnabled: true,
          followUpEnabled: true,
          apiKey: { not: null },
        },
      });

      const nowMs = Date.now();
      for (const settings of enabledWorkspaces) {
        if (!settings.apiKey?.trim()) continue;
        // Quiet hours check (22:00–10:00 in club timezone) so follow-ups never wake guests up at night
        const tz = ((settings as AiSettings & { timezone?: string }).timezone || 'Europe/Moscow').trim() || 'Europe/Moscow';
        try {
          const hourStr = new Intl.DateTimeFormat('en-GB', {
            timeZone: tz,
            hour: '2-digit',
            hour12: false,
          }).format(new Date(nowMs));
          const clubHour = Number(hourStr);
          if (Number.isFinite(clubHour) && (clubHour >= 22 || clubHour < 10)) {
            continue;
          }
        } catch {
          // ignore invalid timezone
        }
        const delayMs = Math.max(5, settings.followUpDelayMinutes || 180) * 60_000;
        const maxCount = Math.max(1, Math.min(5, settings.followUpMaxCount || 2));
        const cutoff = new Date(nowMs - delayMs);

        const candidates = await prisma.conversation.findMany({
          where: {
            workspaceId: settings.workspaceId,
            aiEnabled: { not: false },
            channel: { in: settings.autoReplyChannels },
            followUpCount: { lt: maxCount },
            lastOutgoingAt: { not: null, lte: cutoff },
          },
          include: {
            contact: true,
            account: true,
            escalations: { where: { status: 'PENDING' }, select: { id: true } },
          },
          take: 10,
        });

        for (const conv of candidates) {
          // Never send follow-ups to system/service accounts
          if (isSystemOrServiceMessage(conv.contact, '')) {
            continue;
          }
          // Skip if client already replied after our last outgoing message
          if (conv.lastIncomingAt && conv.lastOutgoingAt && conv.lastIncomingAt >= conv.lastOutgoingAt) {
            continue;
          }
          // Skip if waiting on manager escalation or client currently typing
          if (conv.escalations.length > 0 || pendingDebounces.has(conv.id)) {
            continue;
          }
          // Skip if account is not connected
          if (conv.account.status !== 'CONNECTED') {
            continue;
          }

          try {
            // Increment first to prevent duplicate sends across ticks
            await prisma.conversation.update({
              where: { id: conv.id },
              data: { followUpCount: { increment: 1 }, lastOutgoingAt: new Date() },
            });

            const rawFollowUp = await generateConversationReply(settings.workspaceId, conv.id, {
              allowEscalation: false,
              followUpPrompt: settings.followUpPrompt,
            });
            if (!rawFollowUp || /\[NO_REPLY\]/i.test(rawFollowUp)) continue;
            const followUpText = sanitizeAiReply(rawFollowUp);
            if (!followUpText) continue;

            await sendAiBubblesWithTyping(
              settings.workspaceId,
              conv.id,
              followUpText,
              settings.splitLongReplies,
              { checkAiEnabled: true }
            );
          } catch (err) {
            console.error(`[ai] Follow-up failed for conversation ${conv.id}:`, err);
          }
        }
      }
    } finally {
      running = false;
    }
  };

  setInterval(() => {
    tick().catch((err) => console.error('[ai] Follow-up tick error:', err));
  }, 60_000);
  console.log('[ai] Auto follow-up worker started');
}

export interface CampaignVariant {
  title: string;
  styleHint: string;
  text: string;
}

/**
 * Generates 3 natural, anti-spam Russian campaign text variants tailored to the club's
 * knowledgeBase (prices/zones), segment, goal, idea, tone, and promo code.
 */
export async function generateCampaignVariants(
  workspaceId: string,
  input: {
    goal?: string;
    idea?: string;
    tone?: 'gamer' | 'friendly_vy' | 'short';
    segmentLabel?: string;
    promoCode?: string;
  }
): Promise<{ variants: CampaignVariant[]; model: string }> {
  const settings = await getOrCreateAiSettings(workspaceId);
  if (!settings.apiKey?.trim()) {
    throw new Error('Сначала настройте и сохраните API-ключ AI-ассистента во вкладке «Настройки → AI-ассистент»');
  }

  const toneMap: Record<string, string> = {
    gamer: 'Свойский геймерский на «ты», живой язык админа компьютерного клуба, без официоза и штампов.',
    friendly_vy: 'Дружелюбный, тёплый и вежливый на «Вы», без канцеляризмов.',
    short: 'Максимально короткий и конкретный (1–2 предложения), сразу суть и вопрос в конце.',
  };

  const kbSnippet = (settings.knowledgeBase || '').trim().slice(0, 3500);
  const sysPrompt =
    `Ты — опытный маркетолог и администратор компьютерного клуба${settings.companyName ? ` «${settings.companyName}»` : ''}.\n` +
    `Твоя задача — написать 3 разных, живых, антиспам-безопасных варианта сообщения для рассылки в WhatsApp / Telegram / MAX.\n\n` +
    `СТРОГИЕ ПРАВИЛА ПРОТИВ СПАМ-БАНА:\n` +
    `- Пиши как живой человек в личке, коротко (2–4 предложения, до 350 символов).\n` +
    `- НИКАКОГО КАПСА, восклицательных знаков пачками (!!!), рекламных штампов («УСПЕЙТЕ ТОЛЬКО СЕГОДНЯ», «СКИДКА 99%», «НЕ УПУСТИТЕ»).\n` +
    `- Максимум 1 уместный эмодзи на всё сообщение (или вообще без них).\n` +
    `- Заканчивай мягким живым вопросом (это повышает ответы и резко снижает риск спам-жалоб!).\n` +
    `- Используй только те теги персонализации, которые уместны: {Имя}, {Любимая_Зона}, {Любимый_ПК}, {Любимый_Тариф}, {Категория_Баланса}, {Бонус_В_Подарок}, {Промокод}.\n` +
    `- Стиль: ${toneMap[input.tone || 'gamer'] || toneMap.gamer}\n` +
    (kbSnippet ? `\nКонтекст клуба (прайс и зоны, опирайся на реальные названия и цены):\n${kbSnippet}\n` : '') +
    `\nВЕРНИ СТРОГО ВАЛИДНЫЙ JSON без markdown-обёрток:\n` +
    `{"variants":[{"title":"Короткое название подхода","styleHint":"В чём фишка","text":"Текст сообщения с тегами"}, ...3 штуки]}`;

  const userPrompt =
    `Сегмент аудитории: ${input.segmentLabel || 'Гости клуба'}\n` +
    `Цель рассылки: ${input.goal || 'Вернуть гостя в клуб'}\n` +
    `Промокод: ${input.promoCode || '(не указан)'}\n` +
    `Идея / детали от владельца: ${input.idea?.trim() || 'Пригласить поиграть, напомнить о любимой зоне/балансе и предложить забронировать место.'}\n\n` +
    `Сделай 3 разных варианта:\n` +
    `1) Мягкое личное приглашение (как будто пишет админ со смены)\n` +
    `2) С акцентом на выгоду / бонус / промокод\n` +
    `3) Короткий живой вопрос (высокий процент ответов, минимальный риск бана)`;

  const res = await callLlm(
    { ...settings, temperature: 0.85, maxTokens: Math.max(settings.maxTokens || 800, 1200) },
    [
      { role: 'system', content: sysPrompt },
      { role: 'user', content: userPrompt },
    ]
  );

  let raw = res.content.trim();
  const fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) raw = fence[1].trim();
  const firstBrace = raw.indexOf('{');
  const lastBrace = raw.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    raw = raw.slice(firstBrace, lastBrace + 1);
  }

  const parsed = JSON.parse(raw) as { variants?: CampaignVariant[] };
  const variants = (Array.isArray(parsed?.variants) ? parsed.variants : [])
    .filter((v) => v && typeof v.text === 'string' && v.text.trim().length > 0)
    .slice(0, 3)
    .map((v, i) => ({
      title: String(v.title || `Вариант ${i + 1}`).trim(),
      styleHint: String(v.styleHint || '').trim(),
      text: String(v.text).trim(),
    }));

  if (variants.length === 0) {
    throw new Error('AI не вернул варианты текста, попробуйте ещё раз');
  }

  return { variants, model: res.model };
}

/**
 * Previews how AI rewriteCampaignMessage will uniquely rephrase up to 3 sample guest messages
 * before the campaign is actually launched.
 */
export async function previewCampaignRewrites(
  workspaceId: string,
  samples: Array<{ name?: string; phone?: string; renderedText: string }>,
  customPrompt?: string | null
): Promise<Array<{ name: string; phone: string; original: string; rewritten: string }>> {
  const out: Array<{ name: string; phone: string; original: string; rewritten: string }> = [];
  for (const s of samples.slice(0, 3)) {
    const rewritten = await rewriteCampaignMessage(
      workspaceId,
      s.renderedText,
      { name: s.name || null, phone: s.phone || '' },
      customPrompt || null
    );
    out.push({
      name: s.name || 'Гость',
      phone: s.phone || '',
      original: s.renderedText,
      rewritten,
    });
  }
  return out;
}

