/**
 * legalName.ts
 * Normalises a company name for sponsor-register identity matching without
 * throwing away meaningful words like "uk", "services" or "group".
 */

export interface LegalName {
  base: string;
  form: string;
  trade: string;
}

const LEGAL_FORMS = new Set(['ltd', 'llp', 'plc', 'cic']);

function normaliseTokens(input: string): string[] {
  const tokens = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  const joined: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (/^[a-z]$/.test(tokens[i])) {
      let j = i;
      while (j < tokens.length && /^[a-z]$/.test(tokens[j])) j++;
      if (j - i >= 2) {
        joined.push(tokens.slice(i, j).join(''));
      } else {
        joined.push(tokens[i]);
      }
      i = j;
    } else {
      joined.push(tokens[i]);
      i++;
    }
  }

  if (joined[0] === 'the') joined.shift();
  return joined.map(t => (t === 'limited' ? 'ltd' : t));
}

const legalNameCache = new Map<string, LegalName>();

export function legalName(raw: string): LegalName {
  const key = String(raw ?? '');
  const cached = legalNameCache.get(key);
  if (cached) return cached;

  const working = key
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();

  let mainPart = working;
  let tradePart = '';
  const tradeMatch = working.match(/\b(?:t\/as?|trading\s+as)\b/);
  if (tradeMatch && tradeMatch.index !== undefined) {
    mainPart = working.slice(0, tradeMatch.index);
    tradePart = working.slice(tradeMatch.index + tradeMatch[0].length);
  }

  const mainTokens = normaliseTokens(mainPart);
  let form = '';
  if (mainTokens.length > 0 && LEGAL_FORMS.has(mainTokens[mainTokens.length - 1])) {
    form = mainTokens.pop()!;
  }

  const result: LegalName = {
    base: mainTokens.join(' '),
    form,
    trade: normaliseTokens(tradePart).join(' '),
  };
  legalNameCache.set(key, result);
  return result;
}
