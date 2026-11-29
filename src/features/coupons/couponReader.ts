import type { Cents } from '../../lib/money';
import type { CouponKind } from './types';

/**
 * Legge il testo di un buono cartaceo (es. «5€ BUONO SCONTO da usare su una spesa minima di 15€
 * in prodotti Coop · Dal 23/11 al 29/11/2026 · Massimo 3 buoni in una spesa») e propone i campi.
 * Tutto è un suggerimento: l'utente vede la scheda compilata e la corregge prima di salvare.
 */
export type CouponDraft = {
  value?: number; // centesimi (amount) o percentuale intera (percent)
  kind?: CouponKind;
  minSpend?: Cents;
  startsOn?: string;
  expiresOn?: string;
  /** il buono vale solo sui prodotti a marchio del negozio */
  privateLabel?: boolean;
  chain?: string;
  /** «Massimo 3 buoni in una spesa» */
  maxPerSpesa?: number;
  /** cifre sotto il codice a barre */
  code?: string;
};

const euro = (s: string): Cents => Math.round(parseFloat(s.replace(',', '.')) * 100);

const pad = (n: number) => String(n).padStart(2, '0');
function isoDate(d: string, m: string, y?: string, fallbackYear?: number): string | undefined {
  const day = parseInt(d, 10);
  const mon = parseInt(m, 10);
  let year = y ? parseInt(y, 10) : fallbackYear;
  if (!year) return undefined;
  if (year < 100) year += 2000;
  if (day < 1 || day > 31 || mon < 1 || mon > 12) return undefined;
  return `${year}-${pad(mon)}-${pad(day)}`;
}

export function parseCouponText(lines: string[], chains: string[] = [], today = new Date()): CouponDraft {
  const text = lines.join('\n');
  const flat = text.replace(/\s+/g, ' ');
  const low = flat.toLowerCase();
  const out: CouponDraft = {};

  // spesa minima: «spesa minima di 15€», «minimo 15 €», «spesa di almeno 30 euro», «su 50€ di spesa»
  const min =
    low.match(/spesa\s+(?:minima\s+)?(?:di\s+)?(?:almeno\s+)?(?:€\s*)?(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:€|euro)/) ??
    low.match(/minim[oa]\s+(?:di\s+)?(?:€\s*)?(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:€|euro)?/) ??
    low.match(/(?:su|con)\s+(?:una\s+spesa\s+di\s+)?(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:€|euro)\s+di\s+spesa/);
  if (min) out.minSpend = euro(min[1]);

  // sconto in percentuale
  const pct = low.match(/(?:sconto|buono)[^%\d]{0,20}(\d{1,2})\s*%/) ?? low.match(/-\s*(\d{1,2})\s*%/);
  if (pct) {
    out.kind = 'percent';
    out.value = parseInt(pct[1], 10);
  } else {
    // sconto in euro: «5€ buono sconto», «buono da 5 euro», «sconto di 5€»; si escludono la spesa minima e i massimali
    const cands: { cents: Cents; score: number }[] = [];
    for (const m of flat.matchAll(/(?<![\d,.])(\d{1,2}(?:[.,]\d{2})?)\s*(?:€|euro)/gi)) {
      const cents = euro(m[1]);
      const at = m.index ?? 0;
      const before = low.slice(Math.max(0, at - 40), at);
      const after = low.slice(at, at + 30);
      if (out.minSpend && cents === out.minSpend) continue;
      if (/massimo|max|fino a/.test(before.slice(-20)) || /\bsu\s+\d/.test(after)) continue;
      let score = 1;
      if (/buono|sconto/.test(before + after)) score += 2;
      if (at < flat.length / 3) score += 1; // il valore di solito è in alto, grande
      cands.push({ cents, score });
    }
    // «5» enorme da solo e «€» su un'altra riga
    if (!cands.length) {
      const lone = lines.find((l) => /^\s*\d{1,2}\s*€?\s*$/.test(l));
      if (lone) cands.push({ cents: euro(lone.replace(/[^\d]/g, '')), score: 1 });
    }
    cands.sort((a, b) => b.score - a.score);
    if (cands[0] && (!out.minSpend || cands[0].cents < out.minSpend)) {
      out.kind = 'amount';
      out.value = cands[0].cents;
    }
  }

  // date: «dal 23/11 al 29/11/2026», «valido fino al 30/11/2026», «scade il 30.11.26»
  const D = '(\\d{1,2})[/.\\-](\\d{1,2})(?:[/.\\-](\\d{2,4}))?';
  const range = flat.match(new RegExp(`dal\\s+${D}\\s+al\\s+${D}`, 'i'));
  if (range) {
    const endYear = range[6] ? parseInt(range[6], 10) : today.getFullYear();
    out.expiresOn = isoDate(range[4], range[5], range[6], today.getFullYear());
    out.startsOn = isoDate(range[1], range[2], range[3], endYear < 100 ? endYear + 2000 : endYear);
  } else {
    const until = flat.match(new RegExp(`(?:fino\\s+al|entro\\s+il|scad\\w*\\s+(?:il\\s+)?|valid\\w*\\s+al)\\s*${D}`, 'i'));
    if (until) out.expiresOn = isoDate(until[1], until[2], until[3], today.getFullYear());
  }

  // ambito: prodotti a marchio del negozio
  if (/a\s+marchio|marca\s+(?:del\s+)?(?:negozio|insegna)|prodotti\s+(?:a\s+marchio\s+)?(coop|conad|esselunga|carrefour|despar|lidl|eurospin|pam|crai|sigma)\b/.test(low)) {
    out.privateLabel = true;
  }

  // insegna
  const found = chains.find((c) => new RegExp(`\\b${c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(flat));
  if (found) out.chain = found;

  // massimo N buoni per spesa
  const max = low.match(/massimo\s+(\d)\s+buon/);
  if (max) out.maxPerSpesa = parseInt(max[1], 10);

  // codice: la riga di sole cifre più lunga (8-24 cifre, ammessi spazi)
  const codes = lines.map((l) => l.replace(/\s+/g, '')).filter((l) => /^\d{8,24}$/.test(l));
  if (codes.length) out.code = codes.sort((a, b) => b.length - a.length)[0];

  return out;
}
