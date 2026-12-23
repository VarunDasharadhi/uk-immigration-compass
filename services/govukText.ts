function decodeCodePoint(code: number, fallback: string): string {
  if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return fallback;
  try {
    return String.fromCodePoint(code);
  } catch {
    return fallback;
  }
}

function decodeEntities(text: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ndash: '\u2013',
    mdash: '\u2014',
    hellip: '...',
    lsquo: '\u2018',
    rsquo: '\u2019',
    ldquo: '\u201c',
    rdquo: '\u201d',
    pound: '\u00a3',
    euro: '\u20ac',
    copy: '\u00a9',
    reg: '\u00ae',
    trade: '\u2122',
  };
  return text
    .replace(/&#x([0-9a-fA-F]+);/g, (match, hex: string) =>
      decodeCodePoint(parseInt(hex, 16), match)
    )
    .replace(/&#(\d+);/g, (match, dec: string) =>
      decodeCodePoint(parseInt(dec, 10), match)
    )
    .replace(/&([a-zA-Z]+);/g, (match, name: string) => {
      const value = named[name.toLowerCase()];
      return value === undefined ? match : value;
    });
}

export function htmlToPlainText(html: string): string {
  let text = html;
  text = text.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ');
  text = text.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  text = text.replace(
    /<\/\s*(p|div|h[1-6]|blockquote|section|article)\s*>/gi,
    '\n\n'
  );
  text = text.replace(/<\/\s*(li|tr)\s*>/gi, '\n');
  text = text.replace(/<[^>]*>/g, ' ');
  text = decodeEntities(text);
  text = text.replace(/\r\n?/g, '\n');
  text = text.replace(/[ \t\f\v\u00a0]+/g, ' ');
  text = text
    .split('\n')
    .map(line => line.replace(/ +/g, ' ').trim())
    .join('\n');
  text = text.replace(/\n{3,}/g, '\n\n');
  return text.trim();
}
