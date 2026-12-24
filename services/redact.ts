/**
 * redact.ts
 * Best-effort removal of personal details before text is sent to an AI service.
 * Patterns are deliberately linear so a long hostile input finishes quickly.
 */

const EMAIL_RE = /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g;
const UAN_RE = /\b\d{4}(?:[ -]?\d{4}){3}\b/g;
// The part after "0" must not follow a comma, dot, dash or slash, so the end of
// £10,000 or of 2026-09-03 is never read as the start of a phone number.
const UK_PHONE_RE =
  /(?<!\d)(?:\(?(?:\+44|0044)[\s.()\-]*(?:0[\s.()\-]*)?\d(?:[\s.()\-]*\d){8,9}|(?<!\d[,.\-\/]?)\(?0[\s.()\-]*[1-9](?:[\s.()\-]*\d){8,9})(?!\d)/g;
const INTL_PHONE_RE = /(?:\+|(?<!\d[,.\-\/]?)00)\d(?:[\s.()\-]*\d){7,14}(?!\d)/g;
const GWF_RE = /\bGWF\d{9}\b/gi;
const IHS_RE = /\bIHS[A-Za-z0-9]{9,}\b/gi;
const COS_RE = /\bC[A-Za-z0-9]{10}\b/g;
const CAS_RE = /\b[A-Za-z0-9]{14}\b/g;
const NINO_RE =
  /\b[A-Z]{2}[ -]?\d{2}[ -]?\d{2}[ -]?\d{2}(?:[ -]?[A-D])?(?![A-Za-z0-9])/gi;
const TRIBUNAL_RE = /\b[A-Z]{2}[\/-]\d{4,6}[\/-]\d{4,6}\b/gi;
const SHARE_CODE_RE =
  /(\bshare code\b\s*(?:(?:is\b|:|-)\s*)?\(?\s*)([A-Za-z0-9]{3}(?:[ -]?[A-Za-z0-9]{3}){2})\b/gi;
const REFERENCE_LETTERS_RE = /\b[A-Za-z]{1,2}\d{6,9}(?:\/\d+)?\b/g;
const KEYWORD_NUMBER_RE =
  /\b((?:ref(?:erence)?(?:\s*(?:no\.?|number))?|case\s*(?:id|number|no|ref)|UAN|passport(?:\s*(?:no\.?|number))?))(\s*[:#.]?\s*)(\d+(?:\s+\d+)*)/gi;
const LONG_DIGITS_RE = /\d{7,}/g;

function countDigits(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 48 && code <= 57) count++;
  }
  return count;
}

function looksLikeDate(digits: string): boolean {
  if (digits.length !== 8) return false;
  const valid = (year: number, month: number, day: number) =>
    year >= 1900 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31;
  const yyyymmdd = valid(
    Number(digits.slice(0, 4)),
    Number(digits.slice(4, 6)),
    Number(digits.slice(6, 8))
  );
  if (yyyymmdd) return true;
  const ddmmyyyy = valid(
    Number(digits.slice(4, 8)),
    Number(digits.slice(2, 4)),
    Number(digits.slice(0, 2))
  );
  return ddmmyyyy;
}

function isMoneyContext(whole: string, start: number, end: number): boolean {
  const before = whole.slice(Math.max(0, start - 12), start);
  if (/(?:[£$€]\s*|\b(?:GBP|USD|EUR)\s*)$/i.test(before)) return true;
  const after = whole.slice(end, end + 12);
  if (/^\s*(?:GBP|USD|EUR)\b/i.test(after)) return true;
  return false;
}

export function redactPersonal(text: string): string {
  if (typeof text !== 'string' || !text) return text;

  let out = text.replace(EMAIL_RE, (match) => {
    const trimmed = match.replace(/\.+$/, '');
    const trailing = match.slice(trimmed.length);
    if (!/[A-Za-z0-9]\.[A-Za-z]/.test(trimmed)) return match;
    return `[email removed]${trailing}`;
  });

  // UAN before phone numbers so a 16 digit reference starting with 00 is not
  // mistaken for an international phone number.
  out = out.replace(UAN_RE, '[reference removed]');

  out = out.replace(UK_PHONE_RE, '[phone number removed]');
  out = out.replace(INTL_PHONE_RE, '[phone number removed]');

  out = out.replace(GWF_RE, '[reference removed]');
  out = out.replace(IHS_RE, '[reference removed]');

  out = out.replace(COS_RE, (match) =>
    countDigits(match) >= 5 ? '[reference removed]' : match
  );
  out = out.replace(CAS_RE, (match) =>
    countDigits(match) >= 6 ? '[reference removed]' : match
  );

  out = out.replace(NINO_RE, '[reference removed]');
  out = out.replace(TRIBUNAL_RE, '[reference removed]');

  out = out.replace(SHARE_CODE_RE, (match, prefix: string, code: string) =>
    countDigits(code) > 0 ? `${prefix}[reference removed]` : match
  );

  out = out.replace(REFERENCE_LETTERS_RE, '[reference removed]');

  out = out.replace(
    KEYWORD_NUMBER_RE,
    (match, keyword: string, gap: string, digits: string) =>
      countDigits(digits) >= 7 ? `${keyword}${gap}[reference removed]` : match
  );

  out = out.replace(LONG_DIGITS_RE, (match, offset: number, whole: string) => {
    if (isMoneyContext(whole, offset, offset + match.length)) return match;
    if (looksLikeDate(match)) return match;
    return '[reference removed]';
  });

  return out;
}
