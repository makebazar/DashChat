/**
 * Normalize phone numbers to E.164-like digits with leading '+' (e.g., +79991234567).
 * Converts Russian 8XXXXXXXXXX numbers to +7XXXXXXXXXX automatically.
 */
export function normalizePhone(raw: string): string | null {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 10 || digits.length > 15) {
    return null;
  }
  if (digits.length === 11 && digits.startsWith('8')) {
    return `+7${digits.slice(1)}`;
  }
  return `+${digits}`;
}

const COMMON_FIRST_NAMES = new Set([
  // Male
  'александр', 'саша', 'шура', 'алексей', 'лёша', 'леша', 'андрей', 'антон', 'артём', 'артем',
  'артур', 'богдан', 'борис', 'вадим', 'валентин', 'валерий', 'василий', 'виктор', 'виталий',
  'владимир', 'вова', 'влад', 'владислав', 'вячеслав', 'слава', 'геннадий', 'георгий', 'гоша',
  'глеб', 'григорий', 'гриша', 'давид', 'даниил', 'данил', 'данила', 'даня', 'денис', 'дмитрий',
  'дима', 'евгений', 'женя', 'егор', 'иван', 'ваня', 'игорь', 'илья', 'кирилл', 'константин',
  'костя', 'лев', 'леонид', 'лёня', 'макар', 'максим', 'макс', 'марат', 'марк', 'матвей',
  'михаил', 'миша', 'никита', 'николай', 'коля', 'олег', 'павел', 'паша', 'пётр', 'петр', 'петя',
  'роман', 'рома', 'руслан', 'рустам', 'савелий', 'семён', 'семен', 'сергей', 'серёжа', 'сережа',
  'станислав', 'стас', 'степан', 'стёпа', 'тимур', 'тимофей', 'фёдор', 'федор', 'филипп',
  'эдуард', 'юрий', 'юра', 'ярослав', 'ярик', 'арсений', 'сеня', 'герман', 'демид', 'захар',
  'игнат', 'мирон', 'назар', 'платон', 'родион', 'святослав', 'тарас', 'трофим', 'эмиль',
  'азамат', 'айдар', 'али', 'алишер', 'амир', 'анвар', 'арман', 'аслан', 'ахмед', 'бахтиёр',
  'дамир', 'ильдар', 'ильнар', 'ислам', 'камиль', 'карим', 'магомед', 'мурад', 'наиль',
  'рамиль', 'рафаэль', 'ренат', 'ринат', 'самир', 'тагир', 'фарид', 'шамиль', 'эльдар', 'эрик',
  // Female
  'александра', 'алина', 'алиса', 'алла', 'алёна', 'алена', 'амина', 'анастасия', 'настя',
  'ангелина', 'анна', 'аня', 'арина', 'валентина', 'валерия', 'лера', 'варвара', 'варя', 'вера',
  'вероника', 'виктория', 'вика', 'галина', 'галя', 'дарья', 'даша', 'диана', 'ева', 'евгения',
  'екатерина', 'катя', 'елена', 'лена', 'елизавета', 'лиза', 'жанна', 'злата', 'инна', 'ирина',
  'ира', 'камилла', 'карина', 'кира', 'кристина', 'ксения', 'ксюша', 'лада', 'лариса', 'лидия',
  'лилия', 'любовь', 'люда', 'людмила', 'маргарита', 'рита', 'марина', 'мария', 'маша', 'милана',
  'надежда', 'надя', 'наталья', 'наташа', 'ника', 'нина', 'оксана', 'олеся', 'ольга', 'оля',
  'полина', 'поля', 'рада', 'регина', 'роза', 'светлана', 'света', 'снежана', 'софия', 'софья',
  'соня', 'таисия', 'тамара', 'татьяна', 'таня', 'ульяна', 'эвелина', 'элина', 'эльвира',
  'юлия', 'юля', 'яна', 'аделина', 'айгуль', 'альбина', 'асель', 'гульнара', 'динара', 'зарина',
  'лейла', 'мадина', 'сабина', 'эмилия',
]);

const NON_NAME_WORDS = new Set([
  'гость', 'клиент', 'пользователь', 'игрок', 'админ', 'администратор', 'менеджер',
  'безопасность', 'поддержка', 'сервис', 'бот', 'уведомления', 'система', 'клуб',
  'guest', 'client', 'user', 'admin', 'support', 'max', 'telegram', 'whatsapp', 'none', 'null',
]);

const LATIN_TO_RU_FIRST_NAMES: Record<string, string> = {
  ivan: 'Иван', vanya: 'Ваня', alex: 'Алексей', alexey: 'Алексей', aleksey: 'Алексей',
  alexandr: 'Александр', alexander: 'Александр', sasha: 'Саша', andrey: 'Андрей', andrei: 'Андрей',
  anton: 'Антон', artem: 'Артём', artyom: 'Артём', artur: 'Артур', bogdan: 'Богдан',
  boris: 'Борис', vadim: 'Вадим', victor: 'Виктор', viktor: 'Виктор', vitaly: 'Виталий',
  vitaliy: 'Виталий', vlad: 'Влад', vladislav: 'Владислав', vladimir: 'Владимир', vova: 'Вова',
  gleb: 'Глеб', danil: 'Данил', daniil: 'Даниил', danila: 'Данила', danya: 'Даня',
  denis: 'Денис', dima: 'Дима', dmitry: 'Дмитрий', dmitriy: 'Дмитрий', evgeny: 'Евгений',
  evgeniy: 'Евгений', zhenya: 'Женя', egor: 'Егор', igor: 'Игорь', ilya: 'Илья',
  kirill: 'Кирилл', kostya: 'Костя', konstantin: 'Константин', lev: 'Лев', maksim: 'Максим',
  maxim: 'Максим', max: 'Макс', marat: 'Марат', mark: 'Марк', matvey: 'Матвей',
  misha: 'Миша', mikhail: 'Михаил', nikita: 'Никита', nikolay: 'Николай', kolya: 'Коля',
  oleg: 'Олег', pavel: 'Павел', pasha: 'Паша', petr: 'Пётр', petya: 'Петя',
  roman: 'Роман', roma: 'Рома', ruslan: 'Руслан', rustam: 'Рустам', semen: 'Семён',
  sergey: 'Сергей', sergei: 'Сергей', serega: 'Серёга', stas: 'Стас', stanislav: 'Станислав',
  stepan: 'Степан', timur: 'Тимур', timofey: 'Тимофей', fedor: 'Фёдор', philipp: 'Филипп',
  eduard: 'Эдуард', yury: 'Юрий', yuriy: 'Юрий', yura: 'Юра', yaroslav: 'Ярослав',
  alina: 'Алина', alisa: 'Алиса', alena: 'Алёна', anastasia: 'Анастасия', nastya: 'Настя',
  anna: 'Анна', anya: 'Аня', arina: 'Арина', valeria: 'Валерия', lera: 'Лера',
  vera: 'Вера', veronika: 'Вероника', victoria: 'Виктория', vika: 'Вика', daria: 'Дарья',
  dasha: 'Даша', diana: 'Диана', eva: 'Ева', ekaterina: 'Екатерина', katya: 'Катя',
  elena: 'Елена', lena: 'Лена', liza: 'Лиза', irina: 'Ирина', ira: 'Ира',
  karina: 'Карина', kristina: 'Кристина', ksenia: 'Ксения', ksyusha: 'Ксюша', marina: 'Марина',
  maria: 'Мария', masha: 'Маша', milana: 'Милана', natasha: 'Наташа', natalya: 'Наталья',
  olga: 'Ольга', olya: 'Оля', polina: 'Полина', svetlana: 'Светлана', sveta: 'Света',
  sofia: 'София', sonya: 'Соня', tatiana: 'Татьяна', tanya: 'Таня', yulia: 'Юлия',
  yulya: 'Юля', yana: 'Яна',
};

const PATRONYMIC_RE = /(ович|евич|ич|овна|евна|ична|инична|оглы|кызы)$/i;
const SURNAME_SUFFIX_RE =
  /(ов|ев|ёв|ин|ын|ова|ева|ёва|ина|ына|ский|цкий|ская|цкая|енко|чук|юк|ук|ик|ян|дзе|швили|ович|евич)$/i;

function isCyrillicWord(w: string): boolean {
  return /^[а-яёА-ЯЁ-]{2,24}$/.test(w);
}

function capitalize(w: string): string {
  if (!w) return '';
  return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
}

/**
 * Extract a clean, human-friendly first name from CRM FIO ("Епифанов Андрей Юрьевич" -> "Андрей",
 * "Почкин Иван" -> "Иван") or messenger profile names ("Ivan" -> "Иван").
 * Returns null if the string looks like a surname, phone, nickname, or system label.
 */
export function extractFirstName(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = String(raw)
    .replace(/[\d+()_@#[\]{}<>|/\\*~`^=]+/g, ' ')
    .replace(/[^\p{L}\s-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return null;

  const words = cleaned
    .split(' ')
    .map((w) => w.replace(/^-+|-+$/g, ''))
    .filter((w) => w.length >= 2);

  if (words.length === 0) return null;

  // Reject obvious system / placeholder labels
  if (words.every((w) => NON_NAME_WORDS.has(w.toLowerCase()))) return null;

  // 1. If any token is explicitly in our Russian/CIS first names dictionary (or Latin transliteration):
  //    For "Фамилия Имя Отчество" (3 words with patronymic), prefer token[1] first.
  if (words.length >= 3 && PATRONYMIC_RE.test(words[2])) {
    const candidate = words[1];
    if (isCyrillicWord(candidate) && !NON_NAME_WORDS.has(candidate.toLowerCase())) {
      return capitalize(candidate);
    }
  }

  for (const w of words) {
    const low = w.toLowerCase();
    if (COMMON_FIRST_NAMES.has(low)) {
      return capitalize(w);
    }
    if (LATIN_TO_RU_FIRST_NAMES[low]) {
      return LATIN_TO_RU_FIRST_NAMES[low];
    }
  }

  // 2. Two words: "Фамилия Имя" vs "Имя Фамилия"
  if (words.length === 2) {
    const [w0, w1] = words;
    const w0Surname = SURNAME_SUFFIX_RE.test(w0);
    const w1Surname = SURNAME_SUFFIX_RE.test(w1);
    if (w0Surname && !w1Surname && isCyrillicWord(w1) && !NON_NAME_WORDS.has(w1.toLowerCase())) {
      return capitalize(w1);
    }
    if (w1Surname && !w0Surname && isCyrillicWord(w0) && !NON_NAME_WORDS.has(w0.toLowerCase())) {
      return capitalize(w0);
    }
    // Both look ambiguous (e.g. two unknown words or nickname) — don't risk calling by surname
    return null;
  }

  // 3. Single word: accept only if Cyrillic, not a known non-name, and does not look like a surname
  if (words.length === 1) {
    const w = words[0];
    const low = w.toLowerCase();
    if (NON_NAME_WORDS.has(low)) return null;
    if (isCyrillicWord(w) && !SURNAME_SUFFIX_RE.test(w) && w.length >= 3 && w.length <= 15) {
      return capitalize(w);
    }
    return null;
  }

  return null;
}

/**
 * Render message template with variables like {name}, {phone}
 * and spintax like {Привет|Добрый день|Здравствуйте}.
 */
export function renderTemplate(
  template: string,
  vars: { name?: string | null; phone?: string | null }
): string {
  const cleanFirstName = extractFirstName(vars.name);
  let text = template;

  if (cleanFirstName) {
    text = text.replace(/\{name\}|\{Имя\}/gi, cleanFirstName);
  } else {
    // Cleanly remove ", {name}" / "{name}," so we get "Привет! ..." instead of "Привет, !"
    text = text
      .replace(/,\s*(?:\{name\}|\{Имя\})(?=[!?.]|$|\s)/gi, '')
      .replace(/(?:\{name\}|\{Имя\})\s*,/gi, '')
      .replace(/\{name\}|\{Имя\}/gi, '');
  }

  text = text.replace(/\{phone\}/gi, vars.phone?.trim() || '');

  // Resolve spintax blocks: {opt1|opt2|opt3}
  text = text.replace(/\{([^{}]+\|[^{}]+)\}/g, (_match, group: string) => {
    const options = group.split('|');
    return options[Math.floor(Math.random() * options.length)] ?? options[0];
  });

  // Clean up accidental double spaces or stray punctuation from empty {name}
  return text
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([,!?.])/g, '$1')
    .trim();
}
