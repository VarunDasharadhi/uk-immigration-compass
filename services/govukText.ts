type JsonRecord = Record<string, unknown>;

const GOVUK_BASE = 'https://www.gov.uk';
const API_CONTENT_BASE = `${GOVUK_BASE}/api/content`;
const REQUEST_TIMEOUT_MS = 10_000;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function fetchJson(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      throw new Error(`GOV.UK request failed with status ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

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

function bodyFromDetails(payload: unknown): unknown {
  if (!isRecord(payload) || !isRecord(payload.details)) return undefined;
  return payload.details.body;
}

function htmlAttachment(payload: unknown): { title: string; url: string } | null {
  if (!isRecord(payload) || !isRecord(payload.details)) return null;
  const attachments = payload.details.attachments;
  if (!Array.isArray(attachments)) return null;
  const htmlAttachments = attachments.filter(isRecord).filter(
    attachment => attachment.attachment_type === 'html' && typeof attachment.url === 'string'
  );
  if (htmlAttachments.length === 0) return null;
  const chosen =
    htmlAttachments.find(
      attachment =>
        typeof attachment.title === 'string' &&
        attachment.title.toLowerCase().includes('xplanatory memorandum')
    ) || htmlAttachments[0];
  return {
    title: typeof chosen.title === 'string' ? chosen.title : '',
    url: chosen.url as string,
  };
}

export async function fetchDocumentText(url: string): Promise<string> {
  if (typeof url !== 'string' || !url.startsWith(`${GOVUK_BASE}/`)) {
    throw new Error('Not a GOV.UK document URL');
  }
  const path = url.slice(GOVUK_BASE.length + 1).split(/[?#]/)[0];
  if (!path) throw new Error('GOV.UK document path is empty');

  const payload = await fetchJson(`${API_CONTENT_BASE}/${path}`);
  const attachment = htmlAttachment(payload);

  let html: unknown;
  if (attachment) {
    const attachmentPath = attachment.url.startsWith('/') ? attachment.url : `/${attachment.url}`;
    const attachmentPayload = await fetchJson(`${API_CONTENT_BASE}${attachmentPath}`);
    html = bodyFromDetails(attachmentPayload);
  } else {
    html = bodyFromDetails(payload);
  }

  if (typeof html !== 'string' || html.trim().length === 0) {
    throw new Error('GOV.UK document had no body text');
  }
  const text = htmlToPlainText(html);
  if (!text) throw new Error('GOV.UK document had no body text');
  return text;
}
