import { formatEuro, type Cents } from '../../lib/money';

/**
 * Messaggi da condividere (WhatsApp, Telegram, SMS…) e regola per chiedere la recensione.
 * Il link arriva dalla configurazione a distanza (config/app.json → shareUrl):
 * oggi la pagina dell'APK, poi la scheda del Play Store, senza aggiornare l'app.
 */
export const DEFAULT_SHARE_URL = 'https://play.google.com/store/apps/details?id=it.creaitivity.contospesa';

export function inviteMessage(url: string): string {
  return (
    'Ti consiglio Conto Spesa: inquadri il prezzo e ti fa il totale da solo, ti avvisa se superi la cifra che hai ' +
    'e ti dice quanto manca per usare i buoni sconto. Gratis e senza pubblicità 🛒\n' +
    url
  );
}

export function savedMessage(saved: Cents, url: string): string {
  return (
    `Oggi alla cassa ho risparmiato ${formatEuro(saved)} con i buoni, e sapevo il totale prima di pagare 🎉\n` +
    'Uso Conto Spesa, gratis e senza pubblicità:\n' +
    url
  );
}

/** dopo quante spese concluse chiedere la recensione, e ogni quanti giorni al massimo */
export const REVIEW_AFTER_SESSIONS = 3;
export const REVIEW_EVERY_DAYS = 120;

export function shouldAskReview(sessions: number, lastAskedIso: string | undefined, now = new Date()): boolean {
  if (sessions < REVIEW_AFTER_SESSIONS) return false;
  if (!lastAskedIso) return true;
  const last = Date.parse(lastAskedIso);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= REVIEW_EVERY_DAYS * 86400000;
}
