import type { Cents } from '../../lib/money';
import type { CartItem } from '../cart/types';
import { segmentInfo } from '../catalog/segments';
import type { Store } from '../store/types';
import type { Coupon, CouponScope } from './types';

/** Buoni validi nel negozio scelto: quelli senza insegna valgono ovunque. */
export function couponsForStore(coupons: Coupon[], store?: Store): Coupon[] {
  if (!store?.chain) return coupons;
  const chain = store.chain.toLowerCase();
  return coupons.filter((c) => !c.chain || c.chain.toLowerCase() === chain);
}

/**
 * Buoni della spesa in corso: quelli del negozio scelto, meno quelli che l'utente
 * ha escluso per questa spesa («Non oggi»).
 */
export function couponsForCart(coupons: Coupon[], store: Store | undefined, skip: string[] = []): Coupon[] {
  return couponsForStore(coupons, store).filter((c) => !skip.includes(c.id));
}

/** buoni che si possono scegliere per la spesa di oggi (attivi, validi oggi, del negozio) */
export function selectableCoupons(coupons: Coupon[], store: Store | undefined, today = new Date()): Coupon[] {
  return couponsForStore(coupons, store).filter((c) => isUsableToday(c, today));
}

const todayIso = (d = new Date()) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export { todayIso };

const dayStart = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
const isoToTime = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
};

/** giorni mancanti alla scadenza (0 = scade oggi, negativo = scaduto) */
export function daysToExpiry(c: Coupon, today = new Date()): number | undefined {
  if (!c.expiresOn) return undefined;
  return Math.round((isoToTime(c.expiresOn) - dayStart(today)) / 86_400_000);
}

/** giorni mancanti all'inizio di validità (positivo = non ancora valido) */
export function daysToStart(c: Coupon, today = new Date()): number | undefined {
  if (!c.startsOn) return undefined;
  return Math.round((isoToTime(c.startsOn) - dayStart(today)) / 86_400_000);
}

export function isExpired(c: Coupon, today = new Date()): boolean {
  const d = daysToExpiry(c, today);
  return d != null && d < 0;
}

export function isNotYetValid(c: Coupon, today = new Date()): boolean {
  const d = daysToStart(c, today);
  return d != null && d > 0;
}

/** valido oggi: attivo, già iniziato e non scaduto */
export function isUsableToday(c: Coupon, today = new Date()): boolean {
  return c.active && !isExpired(c, today) && !isNotYetValid(c, today);
}

export function itemInScope(item: CartItem, scope?: CouponScope): boolean {
  if (!scope || scope.kind === 'all') return true;
  if (scope.kind === 'privateLabel') return item.privateLabel === true;
  if (scope.kind === 'otherBrands') return item.privateLabel !== true;
  return item.segment != null && scope.segments.includes(item.segment);
}

/** totale dei soli prodotti su cui vale il buono */
export function eligibleSubtotal(c: Coupon, items: CartItem[]): Cents {
  return items.filter((i) => itemInScope(i, c.scope)).reduce((s, i) => s + i.price * i.qty, 0);
}

export function couponSaving(c: Pick<Coupon, 'kind' | 'value' | 'minSpend'>, base: Cents): Cents {
  if (base < c.minSpend || base <= 0) return 0;
  const raw = c.kind === 'percent' ? Math.round((base * c.value) / 100) : c.value;
  return Math.min(raw, base);
}

export type CouponStatus = {
  coupon: Coupon;
  /** spesa che conta per questo buono */
  base: Cents;
  /** quanto manca per sbloccare la prima copia (o la copia successiva se ne hai più di una) */
  missing: Cents;
  unlocked: boolean;
  saving: Cents;
  /** copie possedute (buoni uguali raggruppati) e copie che la spesa di oggi permette di usare */
  copies: number;
  copiesUsable: number;
  /** tutti i buoni uguali raggruppati in questo stato */
  group: Coupon[];
};

export type CouponProgress = {
  /** buoni su tutta la spesa, validi oggi, ordinati per spesa minima (la "linea") */
  milestones: Coupon[];
  /** buoni limitati a marca o reparto, ciascuno con il suo avanzamento */
  scoped: CouponStatus[];
  /** buoni attivi ma non ancora validi oggi (promemoria) */
  upcoming: Coupon[];
  unlocked: Coupon[];
  /** buoni applicati al conto (uno solo, o tutti se cumulabili; le copie dello stesso buono valgono sempre) */
  applied: Coupon[];
  /** per ogni buono applicato, quante copie si usano */
  appliedCopies: Record<string, number>;
  discount: Cents;
  toPay: Cents;
  /** prossimo traguardo sulla linea */
  next?: { coupon: Coupon; missing: Cents; extraSaving: Cents };
  scaleMax: Cents;
};

const isWholeCart = (c: Coupon) => !c.scope || c.scope.kind === 'all';

export const copiesOf = (c: Coupon) => Math.max(1, Math.min(9, Math.floor(c.copies ?? 1)));

const scopeKey = (s?: CouponScope) =>
  !s || s.kind === 'all' ? 'all' : s.kind === 'segments' ? `seg:${[...s.segments].sort().join(',')}` : s.kind;

/** chiave dei buoni «uguali»: si sommano come copie dello stesso buono */
export function sameCouponKey(c: Coupon): string {
  return [c.kind, c.value, c.minSpend, scopeKey(c.scope), (c.chain ?? '').toLowerCase(), c.expiresOn ?? ''].join('|');
}

export function computeCouponProgress(
  coupons: Coupon[],
  items: CartItem[],
  stackable: boolean,
  today = new Date(),
): CouponProgress {
  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);
  const usable = coupons.filter((c) => isUsableToday(c, today));
  const upcoming = coupons.filter((c) => c.active && isNotYetValid(c, today));

  // buoni uguali (stesso sconto, spesa minima, ambito e insegna) = copie dello stesso buono
  const groups = new Map<string, Coupon[]>();
  for (const c of usable) {
    const k = sameCouponKey(c);
    groups.set(k, [...(groups.get(k) ?? []), c]);
  }

  const statuses: CouponStatus[] = [...groups.values()].map((group) => {
    const c = group[0];
    const copies = c.kind === 'percent' ? 1 : group.reduce((n, g) => n + copiesOf(g), 0);
    const base = isWholeCart(c) ? subtotal : eligibleSubtotal(c, items);
    const usableCopies =
      base <= 0 ? 0 : c.minSpend > 0 ? Math.min(copies, Math.floor(base / c.minSpend)) : copies;
    const one = couponSaving(c, base);
    const nextTarget = c.minSpend * Math.min(copies, usableCopies + 1);
    return {
      coupon: c,
      base,
      missing: usableCopies === 0 ? Math.max(0, c.minSpend - base) : Math.max(0, nextTarget - base),
      unlocked: usableCopies > 0,
      saving: Math.min(base, one * usableCopies),
      copies,
      copiesUsable: usableCopies,
      group,
    };
  });

  let applied: CouponStatus[];
  if (stackable) {
    applied = statuses.filter((s) => s.saving > 0);
  } else {
    const best = statuses.reduce<CouponStatus | undefined>((acc, s) => (!acc || s.saving > acc.saving ? s : acc), undefined);
    applied = best && best.saving > 0 ? [best] : [];
  }
  // distribuisce le copie usate sui buoni del gruppo (prima quelli che scadono prima)
  const appliedCopies: Record<string, number> = {};
  const appliedCoupons: Coupon[] = [];
  for (const s of applied) {
    let left = Math.max(1, s.copiesUsable);
    const ordered = [...s.group].sort((x, y) => (x.expiresOn ?? '9999').localeCompare(y.expiresOn ?? '9999'));
    for (const g of ordered) {
      if (left <= 0) break;
      const take = Math.min(left, copiesOf(g));
      appliedCopies[g.id] = take;
      appliedCoupons.push(g);
      left -= take;
    }
  }
  const discount = Math.min(subtotal, applied.reduce((sum, s) => sum + s.saving, 0));

  const milestones = statuses
    .filter((s) => isWholeCart(s.coupon))
    .map((s) => s.coupon)
    .sort((a, b) => a.minSpend - b.minSpend);
  const nextCoupon = milestones.find((c) => c.minSpend > subtotal);
  let next: CouponProgress['next'];
  if (nextCoupon) {
    const savingThen = couponSaving(nextCoupon, nextCoupon.minSpend);
    next = {
      coupon: nextCoupon,
      missing: nextCoupon.minSpend - subtotal,
      extraSaving: Math.max(0, stackable ? savingThen : savingThen - discount),
    };
  }
  const top = milestones.length ? milestones[milestones.length - 1].minSpend : 0;

  return {
    milestones,
    scoped: statuses.filter((s) => !isWholeCart(s.coupon)).sort((a, b) => a.missing - b.missing),
    upcoming,
    unlocked: statuses.filter((s) => s.unlocked).map((s) => s.coupon),
    applied: appliedCoupons,
    appliedCopies,
    discount,
    toPay: subtotal - discount,
    next,
    scaleMax: Math.max(Math.round(top * 1.1), subtotal, 1),
  };
}

export function describeCoupon(c: Pick<Coupon, 'kind' | 'value'>): string {
  if (c.value === 0) return 'Obiettivo di spesa';
  return c.kind === 'percent' ? `-${c.value}%` : `-${(c.value / 100).toFixed(2).replace('.', ',')} €`;
}

/** "tutta la spesa", "prodotti a marchio del negozio", "Carne e Pesce"… */
export function describeScope(scope?: CouponScope): string {
  if (!scope || scope.kind === 'all') return 'tutta la spesa';
  if (scope.kind === 'privateLabel') return 'prodotti a marchio del negozio';
  if (scope.kind === 'otherBrands') return 'prodotti di altre marche';
  const names = scope.segments.map((s) => segmentInfo(s).label);
  if (names.length === 0) return 'nessun reparto';
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} e ${names[names.length - 1]}`;
}

/** id dei buoni sbloccati adesso che prima non lo erano (per avvisare una sola volta) */
export function newlyUnlocked(before: string[], now: Coupon[]): Coupon[] {
  return now.filter((c) => !before.includes(c.id));
}

/**
 * Ordine della lista buoni: prima quelli utilizzabili oggi (scadenza più vicina in alto),
 * poi quelli che valgono più avanti, poi spenti, scaduti e già usati.
 */
export function couponSortKey(c: Coupon, today = new Date()): [number, number] {
  const exp = daysToExpiry(c, today);
  const soon = exp ?? 9999;
  if (c.usedOn) return [4, -Date.parse(c.usedOn)];
  if (isExpired(c, today)) return [3, -soon];
  if (!c.active) return [2, soon];
  if (isNotYetValid(c, today)) return [1, daysToStart(c, today) ?? 0];
  return [0, soon];
}

export function sortCoupons(list: Coupon[], today = new Date()): Coupon[] {
  return [...list].sort((a, b) => {
    const ka = couponSortKey(a, today);
    const kb = couponSortKey(b, today);
    return ka[0] - kb[0] || ka[1] - kb[1] || a.minSpend - b.minSpend;
  });
}

export type CouponState = 'usable' | 'upcoming' | 'off' | 'expired' | 'used';
export function couponState(c: Coupon, today = new Date()): CouponState {
  return (['usable', 'upcoming', 'off', 'expired', 'used'] as const)[couponSortKey(c, today)[0]];
}
