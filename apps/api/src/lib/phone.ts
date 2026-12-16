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

/**
 * Render message template with variables like {name}, {phone}
 * and spintax like {Привет|Добрый день|Здравствуйте}.
 */
export function renderTemplate(
  template: string,
  vars: { name?: string | null; phone?: string | null }
): string {
  let text = template
    .replace(/\{name\}/gi, vars.name?.trim() || '')
    .replace(/\{phone\}/gi, vars.phone?.trim() || '');

  // Resolve spintax blocks: {opt1|opt2|opt3}
  text = text.replace(/\{([^{}]+\|[^{}]+)\}/g, (_match, group: string) => {
    const options = group.split('|');
    return options[Math.floor(Math.random() * options.length)] ?? options[0];
  });

  // Clean up accidental double spaces from empty {name}
  return text.replace(/[ \t]{2,}/g, ' ').replace(/ ,/g, ',').trim();
}
