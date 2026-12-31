/**
 * Prova a riconoscere il NOME del prodotto tra le righe lette sul cartellino.
 * Scarta prezzi, codici, date e parole tipiche dell'etichetta; preferisce righe
 * con molte lettere, in maiuscolo e in alto. Il risultato è solo un suggerimento:
 * l'utente può sempre correggerlo.
 */
const STOP_WORDS =
  /\b(prezzo|offerta|promo|sconto|risparmi|euro|eur|al\s*kg|al\s*lt|al\s*litro|kg|cod|codice|art|lotto|scad|scadenza|iva|valido|fino|dal|al\b|carta|tessera|fedelt|soci|cad|pz|confezione|conf\b|confezionato|consumarsi|entro|peso|netto|tara|ean|sottocosto|prendi|paghi|anzich|invece|prima|ora\b|solo|hanshow|vusion|ses|imagotag|pricer|imb)\b/i;
/** indirizzi web, percorsi, e-mail e file: rumore di schermo o di pagina */
const NOISE_LINE = /(https?:|www\.|\.(it|com|org|net|eu)\b|\S\/\S|@|wp-content|\.jpe?g\b)/i;
/** riga di codici (Cod…, EAN…, 8–14 cifre): il nome sta spesso subito prima */
const CODE_LINE = /(\b(cod|ean)\b|\b\d{8,14}\b)/i;
const PRICE_LIKE = /\d+\s?[.,]\s?\d{2}/;

export function extractProductName(lines: string[]): string | undefined {
  let best: { text: string; score: number } | undefined;
  const norm = (t: string) => t.replace(/\s+/g, ' ').trim().toLowerCase();
  const cleanLines = lines.filter((l) => !NOISE_LINE.test(l));
  const seen = new Map<string, number>();
  for (const l of cleanLines) seen.set(norm(l), (seen.get(norm(l)) ?? 0) + 1);

  cleanLines.forEach((raw, index) => {
    const line = raw.replace(/\s+/g, ' ').trim();
    if (line.length < 3 || line.length > 60) return;
    // «100%» nel nome è normale (es. «100% farina di piselli»); «-30%» invece è uno sconto
    if (PRICE_LIKE.test(line) || /€/.test(line) || /-\s*\d+\s*%/.test(line)) return;
    if (STOP_WORDS.test(line)) return;

    const letters = (line.match(/[A-Za-zÀ-ÿ]/g) ?? []).length;
    const digits = (line.match(/\d/g) ?? []).length;
    if (letters < 3 || digits > letters / 2) return;

    const upper = (line.match(/[A-ZÀ-Ý]/g) ?? []).length;
    let score = Math.min(letters, 30);
    if (upper / letters > 0.7) score += 8; // i nomi sui cartellini sono spesso in maiuscolo
    score -= index; // il nome di solito è in alto (ma sui cartellini elettronici è sotto il prezzo)
    if (line.split(' ').length >= 2) score += 3;
    if (line.length >= 15) score += 4;
    if ((seen.get(norm(line)) ?? 0) > 1) score += 4; // letto più volte = più affidabile
    const next = cleanLines.slice(index + 1, index + 4);
    if (next.some((n) => CODE_LINE.test(n) && !PRICE_LIKE.test(n))) score += 6; // subito prima di «Cod/EAN»

    if (!best || score > best.score) best = { text: line, score };
  });

  return best ? toNiceCase(best.text) : undefined;
}

const ABBREV: Record<string, string> = {
  rigat: 'rigatoni', pisell: 'piselli', prosc: 'prosciutto', mozz: 'mozzarella', bev: 'bevanda',
  cioc: 'cioccolato', ciocc: 'cioccolato', bisc: 'biscotti', yog: 'yogurt', pomod: 'pomodoro',
  spagh: 'spaghetti', marm: 'marmellata', maion: 'maionese', sal: 'salame', form: 'formaggio', succ: 'succo',
};
const PACKAGING = /\s+(pet|vap|bt|bott|cf|conf|pz)$/i;

/** ML250 → 250ml, G240 → 240g, 1 L → 1L: l'unità va dopo il numero */
function normalizeUnits(t: string): string {
  return t
    .replace(/\b(ml|cl|kg|gr|g|l|lt)\s?(\d+(?:[.,]\d+)?)\b/gi, (_, u, n) => `${n}${u.toLowerCase() === 'l' || u.toLowerCase() === 'lt' ? 'L' : u.toLowerCase()}`)
    .replace(/(\d)\s?(l|lt)\b/gi, '$1L')
    .replace(/(\d)\s?(g|gr|kg|ml|cl)\b/gi, (_, n, u) => `${n}${u.toLowerCase()}`);
}

/** "LATTE INTERO PARMALAT 1L" -> "Latte intero parmalat 1L"; "RIGAT.100% F.PISELL." -> "Rigatoni 100% f. piselli" */
export function toNiceCase(text: string): string {
  let t = text.replace(/\s+/g, ' ').trim();
  if (t === t.toUpperCase()) t = t.toLowerCase(); // nomi tutti in maiuscolo → minuscolo, prima delle abbreviazioni
  // abbreviazioni scritte con il punto: «F.PISELL.PER» → parole separate
  t = t.replace(/([A-Za-zÀ-ÿ])\.(?=[A-Za-zÀ-ÿ0-9])/g, '$1. ').replace(/(\d%?)\.(?=[A-Za-zÀ-ÿ])/g, '$1 ');
  t = t.replace(/\s+/g, ' ');
  t = t.replace(/\b([A-Za-zÀ-ÿ]{3,})\./g, (m, w: string) => {
    const full = ABBREV[w.toLowerCase()];
    return full ?? m;
  });
  while (PACKAGING.test(t)) t = t.replace(PACKAGING, '');
  const out = normalizeUnits(t).trim();
  if (out.length <= 40) return out.charAt(0).toUpperCase() + out.slice(1);
  const cut = out.slice(0, 40);
  const sp = cut.lastIndexOf(' ');
  const short = sp > 15 ? cut.slice(0, sp) : cut;
  return short.charAt(0).toUpperCase() + short.slice(1);
}
