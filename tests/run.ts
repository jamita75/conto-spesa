import assert from 'node:assert/strict';
import { buildAnonymousRecord } from '../src/features/analytics/collector';
import { makeBarcode } from '../src/features/barcode/encode';
import { budgetStatus, budgetWorsened } from '../src/features/budget/budget';
import { parseRemoteConfig, pickSponsored, updateNeed } from '../src/features/remote/config';
import { inviteMessage, savedMessage, shouldAskReview } from '../src/features/share/share';
import { parseCouponText } from '../src/features/coupons/couponReader';
import { guessPrivateLabel } from '../src/features/catalog/privateLabel';
import { guessSegment } from '../src/features/catalog/segments';
import {
  computeCouponProgress,
  couponState,
  couponsForCart,
  couponsForStore,
  describeScope,
  newlyUnlocked,
  sortCoupons,
} from '../src/features/coupons/couponLogic';
import { monthSummary } from '../src/features/history/types';
import { extractProductName } from '../src/features/ocr/nameParser';
import { parseOffersFile, visibleOffers } from '../src/features/offers/feed';
import type { Coupon } from '../src/features/coupons/types';
import { extractPriceCandidates, extractQuantities, pickConfidentPrice } from '../src/features/ocr/priceParser';
import { parseEuroInput } from '../src/lib/money';
import { initialState, migrate, reducer } from '../src/store/reducer';

let passed = 0;
const t = (name: string, fn: () => void) => {
  fn();
  passed++;
  console.log('✓', name);
};

// --- parser prezzi etichette ---
t('etichetta semplice', () => {
  const c = extractPriceCandidates(['LATTE INTERO 1L', '€ 1,29', '1,29 €/l']);
  assert.equal(c[0].cents, 129);
});
t('prezzo al kg non preselezionato', () => {
  const c = extractPriceCandidates(['Prosciutto cotto 120g', '2,49 €', '20,75 €/kg']);
  assert.equal(c[0].cents, 249);
  assert.ok(c.find((x) => x.cents === 2075)?.isUnitPrice);
});
t('prezzo barrato vs offerta', () => {
  const c = extractPriceCandidates(['prima 3,49', 'OFFERTA', '2,49€']);
  assert.equal(c[0].cents, 249);
});
t('ignora date e percentuali', () => {
  const c = extractPriceCandidates(['valido fino al 12.05.26', '-30%', '4,99']);
  assert.deepEqual(c.map((x) => x.cents), [499]);
});
t('euro grandi e centesimi piccoli separati', () => {
  const c = extractPriceCandidates(['PASTA', '1 99']);
  assert.equal(c[0].cents, 199);
});
t('punto decimale', () => {
  assert.equal(extractPriceCandidates(['EUR 12.50'])[0].cents, 1250);
});

// --- etichette del fresco (vaschette pesate) ---
t('vaschetta: prende il da pagare, non peso né €/kg', () => {
  const lines = ['PETTO DI POLLO A FETTE', 'Peso netto kg 0,532', 'Prezzo €/kg 12,90', 'Da pagare € 6,86', 'Confezionato il 24/11/26'];
  const c = extractPriceCandidates(lines);
  assert.equal(c[0].cents, 686);
  assert.equal(pickConfidentPrice(c)?.cents, 686);
  assert.ok(!c.some((x) => x.cents === 53));
});
t('vaschetta: numeri su righe separate', () => {
  const lines = ['MACINATO SCELTO', 'PESO NETTO', '0,450 kg', '€/kg', '9,90', 'PREZZO €', '4,46'];
  const c = extractPriceCandidates(lines);
  assert.equal(c[0].cents, 446);
  assert.ok(c.find((x) => x.cents === 990)?.isUnitPrice);
});
t('vaschetta: peso con 2 decimali non è un prezzo', () => {
  const c = extractPriceCandidates(['Zucchine', 'kg 1,25', 'Importo € 2,49']);
  assert.deepEqual(c.map((x) => x.cents), [249]);
});

// --- modalità automatica ---
t('auto: etichetta chiara → prezzo sicuro', () => {
  const c = extractPriceCandidates(['Prosciutto cotto 120g', '2,49 €', '20,75 €/kg']);
  assert.equal(pickConfidentPrice(c)?.cents, 249);
});
t('auto: due prezzi simili → chiede conferma', () => {
  const c = extractPriceCandidates(['3,49 €', '2,49 €']);
  assert.equal(pickConfidentPrice(c), null);
});
t('auto: numero senza € → chiede conferma', () => {
  assert.equal(pickConfidentPrice(extractPriceCandidates(['cod 12,30 lotto'])), null);
});

// --- input utente ---
t('input euro', () => {
  assert.equal(parseEuroInput('12,5'), 1250);
  assert.equal(parseEuroInput('€ 3'), 300);
  assert.equal(parseEuroInput('abc'), null);
});

// --- coupon ---
const cp = (minSpend: number, value: number, kind: 'amount' | 'percent' = 'amount', extra: Partial<Coupon> = {}): Coupon => ({
  id: `${minSpend}-${value}`, name: `c${minSpend}`, minSpend, value, kind, active: true, ...extra,
});
const cartOf = (cents: number) => [{ id: 'x', price: cents, qty: 1, source: 'manual' as const, createdAt: 0 }];
t('prossimo traguardo e quanto manca', () => {
  const p = computeCouponProgress([cp(5000, 500), cp(8000, 1000)], cartOf(4380), false);
  assert.equal(p.discount, 0);
  assert.equal(p.next?.missing, 620);
  assert.equal(p.next?.extraSaving, 500);
});
t('applica il migliore se non cumulabili', () => {
  const p = computeCouponProgress([cp(5000, 500), cp(3000, 10, 'percent')], cartOf(6000), false);
  assert.equal(p.discount, 600); // 10% di 60 € = 6 € > 5 €
  assert.equal(p.toPay, 5400);
});
t('somma se cumulabili', () => {
  const p = computeCouponProgress([cp(5000, 500), cp(3000, 200)], cartOf(6000), true);
  assert.equal(p.discount, 700);
});
t('ignora scaduti e disattivi', () => {
  const p = computeCouponProgress(
    [cp(1000, 500, 'amount', { expiresOn: '2020-01-01' }), cp(1000, 300, 'amount', { active: false })],
    cartOf(2000),
    false,
  );
  assert.equal(p.discount, 0);
  assert.equal(p.milestones.length, 0);
});
t('obiettivo senza sconto', () => {
  const p = computeCouponProgress([cp(5000, 0)], cartOf(3000), false);
  assert.equal(p.next?.missing, 2000);
  assert.equal(p.discount, 0);
});

// --- nome prodotto ---
t('nome: riga in maiuscolo in alto', () => {
  assert.equal(extractProductName(['LATTE INTERO PARMALAT 1L', '€ 1,29', '1,29 €/l']), 'Latte intero parmalat 1L');
});
t('nome: scarta parole da cartellino', () => {
  assert.equal(extractProductName(['OFFERTA', 'Prosciutto cotto', '2,49 €', 'prezzo al kg 20,75']), 'Prosciutto cotto');
});
t('nome: nessun nome leggibile', () => {
  assert.equal(extractProductName(['2,49', '8001234567890']), undefined);
});

// --- codici a barre ---
t('barcode: 13 cifre valide → EAN-13', () => {
  const b = makeBarcode('4006381333931');
  assert.equal(b?.format, 'EAN13');
  assert.equal(b?.modules.length, 95);
});
t('barcode: 12 cifre → EAN-13 con cifra di controllo', () => {
  assert.equal(makeBarcode('400638133393')?.text, '4006381333931');
});
t('barcode: alfanumerico → Code 128', () => {
  const b = makeBarcode('SCONTO5');
  assert.equal(b?.format, 'CODE128');
  assert.ok(b!.modules.startsWith('11010010000')); // start B
});
t('barcode: vuoto → nessun codice', () => assert.equal(makeBarcode('  '), null));

// --- storico ---
t('storico: riepilogo del mese', () => {
  const nov = new Date(2026, 10, 10).getTime();
  const oct = new Date(2026, 9, 10).getTime();
  const base = { items: [], subtotal: 0, couponsUsed: [] };
  const s = monthSummary(
    [
      { ...base, id: 'a', date: nov, store: { type: 'food' }, toPay: 4500, discount: 500 },
      { ...base, id: 'b', date: nov, store: { type: 'nonfood' }, toPay: 2000, discount: 0 },
      { ...base, id: 'c', date: oct, store: { type: 'food' }, toPay: 9999, discount: 0 },
    ],
    2026,
    10,
  );
  assert.deepEqual([s.count, s.spent, s.saved, s.byType.food, s.byType.nonfood], [2, 6500, 500, 4500, 2000]);
});

// --- consenso e statistiche anonime ---
t('statistiche: senza consenso nessun record', () => {
  const s = { id: 'x', date: Date.now(), items: [], subtotal: 0, discount: 0, toPay: 0, couponsUsed: [] };
  assert.equal(buildAnonymousRecord(s, { stats: false, partners: false }, []), null);
});
t('statistiche: insegna scritta a mano non viene inviata', () => {
  const s = {
    id: 'x', date: Date.now(), store: { type: 'food' as const, chain: 'Bottega di Mario' },
    items: [{ id: '1', price: 100, qty: 1, source: 'scan' as const, createdAt: 0, label: 'Pane' }],
    subtotal: 100, discount: 0, toPay: 100, couponsUsed: [],
  };
  const r = buildAnonymousRecord(s, { stats: true, partners: false }, ['Conad']);
  assert.equal(r?.chain, undefined);
  assert.equal(r?.items[0].name, 'Pane');
  assert.equal(r?.shareWithPartners, false);
});

// --- coupon per insegna ---
t('coupon: filtrati per insegna del negozio', () => {
  const list = [cp(1000, 100, 'amount', { chain: 'Conad' }), cp(1000, 200, 'amount', { chain: 'Coop' }), cp(1000, 50)];
  assert.deepEqual(couponsForStore(list, { type: 'food', chain: 'Conad' }).map((c) => c.value), [100, 50]);
  assert.equal(couponsForStore(list, undefined).length, 3);
});

// --- reparti e marca del negozio ---
t('reparto dal nome', () => {
  assert.equal(guessSegment('Petto di pollo a fette'), 'carne');
  assert.equal(guessSegment('Zucchine chiare'), 'fruttaVerdura');
  assert.equal(guessSegment('Mozzarella di bufala'), 'salumiFormaggi');
  assert.equal(guessSegment('Spaghetti n.5'), 'dispensa');
  assert.equal(guessSegment('Detersivo lavatrice'), 'casaIgiene');
  assert.equal(guessSegment('Xyz'), undefined);
});
t('marca del negozio dal nome', () => {
  assert.equal(guessPrivateLabel('Passata Conad 700g', 'Conad'), true);
  assert.equal(guessPrivateLabel('Latte Milbona', undefined), true);
  assert.equal(guessPrivateLabel('Passata Mutti', 'Conad'), undefined);
});

// --- buoni per reparto / marca / data di inizio ---
const item = (price: number, qty: number, extra: object = {}) => ({ id: Math.random().toString(), price, qty, source: 'scan' as const, createdAt: 0, ...extra });
t('buono reparto: conta solo la carne', () => {
  const items = [item(800, 1, { segment: 'carne' }), item(1500, 1, { segment: 'dispensa' })];
  const c = cp(1000, 300, 'amount', { scope: { kind: 'segments', segments: ['carne'] } });
  const p = computeCouponProgress([c], items, false);
  assert.equal(p.scoped[0].base, 800);
  assert.equal(p.scoped[0].missing, 200);
  assert.equal(p.discount, 0);
  const p2 = computeCouponProgress([c], [...items, item(300, 1, { segment: 'carne' })], false);
  assert.equal(p2.discount, 300);
});
t('buono marca del negozio: 20% solo sui prodotti a marchio', () => {
  const items = [item(1000, 1, { privateLabel: true }), item(1000, 1)];
  const p = computeCouponProgress([cp(500, 20, 'percent', { scope: { kind: 'privateLabel' } })], items, false);
  assert.equal(p.discount, 200);
});
t('buono non ancora valido: non conta ma viene ricordato', () => {
  const tomorrow = new Date(Date.now() + 86_400_000);
  const iso = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;
  const p = computeCouponProgress([cp(100, 50, 'amount', { startsOn: iso })], [item(500, 1)], false);
  assert.equal(p.discount, 0);
  assert.equal(p.upcoming.length, 1);
});
t('descrizione ambito', () => {
  assert.equal(describeScope({ kind: 'segments', segments: ['carne', 'pesce', 'fruttaVerdura'] }), 'Carne, Pesce e Frutta e verdura');
});

// --- stato dell'app ---
t('migrazione v1 → v2 conserva carrello e buoni', () => {
  const v1 = { schema: 1, items: [{ id: 'i', price: 100, qty: 2, source: 'manual', createdAt: 0 }], coupons: [cp(500, 50)], settings: { stackCoupons: true } };
  const s = migrate(v1);
  assert.equal(s.schema, 4);
  assert.equal(s.items.length, 1);
  assert.equal(s.coupons.length, 1);
  assert.equal(s.settings.stackCoupons, true);
  assert.equal(s.settings.autoScan, true);
  assert.equal(s.onboarded, true);
  assert.deepEqual([s.consent.stats, s.consent.partners], [false, false]);
});
t('concludi spesa: va nello storico con lo sconto e svuota il carrello', () => {
  let s = reducer({ ...initialState, store: { type: 'food', chain: 'Conad' } }, { type: 'coupon/add', coupon: { name: 'B', minSpend: 1000, kind: 'amount', value: 200, active: true, chain: 'Conad' } });
  s = reducer(s, { type: 'item/add', item: { price: 600, qty: 2, source: 'scan', label: 'Pasta' } });
  s = reducer(s, { type: 'session/finish', id: 'sess' });
  assert.equal(s.items.length, 0);
  assert.deepEqual([s.history[0].subtotal, s.history[0].discount, s.history[0].toPay], [1200, 200, 1000]);
  assert.equal(s.analyticsQueue.length, 0); // nessun consenso → nessun record
});
t('consenso: dato e poi revocato svuota la coda', () => {
  let s = reducer(initialState, { type: 'consent/set', patch: { stats: true } });
  s = reducer(s, { type: 'item/add', item: { price: 100, qty: 1, source: 'manual' } });
  s = reducer(s, { type: 'session/finish', id: 'a' });
  assert.equal(s.analyticsQueue.length, 1);
  assert.ok(s.consent.updatedAt && s.consent.policyVersion);
  s = reducer(s, { type: 'consent/set', patch: { stats: false } });
  assert.equal(s.analyticsQueue.length, 0);
});

// --- offerte riservate (file online) e Socio fondatore ---
t('offerte: file letto in modo tollerante', () => {
  const file = JSON.parse(require('fs').readFileSync('offers/offerte.json', 'utf8'));
  assert.deepEqual(parseOffersFile(file), []);
  const list = parseOffersFile({
    offers: [
      file._esempio,
      { id: 'rotta', title: 'senza valore' , value: 'abc' },
      { id: 'perc', title: '200%', kind: 'percent', value: 200 },
      { title: 'senza id', value: 100 },
    ],
  });
  assert.equal(list.length, 1);
  assert.deepEqual(list[0].scope, { kind: 'segments', segments: ['carne'] });
  assert.equal(list[0].foundersOnly, true);
});
t('offerte: solo fondatori e non scadute', () => {
  const offers = parseOffersFile({ offers: [
    { id: 'a', title: 'A', value: 100, foundersOnly: true },
    { id: 'b', title: 'B', value: 100, expiresOn: '2020-01-01' },
    { id: 'c', title: 'C', value: 100 },
  ] });
  assert.deepEqual(visibleOffers(offers, false).map((o) => o.id), ['c']);
  assert.deepEqual(visibleOffers(offers, true).map((o) => o.id), ['a', 'c']);
});
t('consenso partner → Socio fondatore, prendi offerta una sola volta', () => {
  let s = reducer(initialState, { type: 'consent/set', patch: { partners: true } });
  assert.ok(s.founderSince);
  const since = s.founderSince;
  s = reducer(s, { type: 'consent/set', patch: { partners: false } });
  s = reducer(s, { type: 'consent/set', patch: { partners: true } });
  assert.equal(s.founderSince, since);
  const [offer] = parseOffersFile({ offers: [{ id: 'x', title: 'X', value: 300, minSpend: 1500, code: 'X3' }] });
  s = reducer(s, { type: 'offer/claim', offer });
  s = reducer(s, { type: 'offer/claim', offer });
  assert.equal(s.coupons.length, 1);
  assert.deepEqual([s.coupons[0].source, s.coupons[0].offerId, s.coupons[0].code], ['partner', 'x', 'X3']);
});
t('migrazione v2 → v3 aggiunge le offerte', () => {
  const s = migrate({ schema: 2, onboarded: true, items: [], coupons: [], history: [], settings: {}, consent: { stats: true, partners: false }, analyticsQueue: [] });
  assert.deepEqual([s.schema, s.offers.length, s.consent.stats, s.onboarded], [4, 0, false, false]);
});

// --- codice pseudonimo, invio e diritti ---
const PID = '3b1f2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
t('codice: nasce col primo consenso e resta lo stesso', () => {
  let s = reducer(initialState, { type: 'consent/set', patch: { stats: true }, newPid: PID });
  assert.equal(s.pid, PID);
  s = reducer(s, { type: 'consent/set', patch: { partners: true }, newPid: 'altro' });
  assert.equal(s.pid, PID);
});
t('codice: nessun consenso → nessun codice', () => {
  const s = reducer(initialState, { type: 'consent/set', patch: { stats: false, partners: false }, newPid: PID });
  assert.equal(s.pid, undefined);
});
t('revoca totale: codice eliminato, cancellazione chiesta al server, coda svuotata', () => {
  let s = reducer(initialState, { type: 'consent/set', patch: { stats: true, partners: true }, newPid: PID });
  s = reducer(s, { type: 'item/add', item: { price: 100, qty: 1, source: 'manual' } });
  s = reducer(s, { type: 'session/finish', id: 'sess-1' });
  assert.equal(s.analyticsQueue[0].rid, 'sess-1');
  s = reducer(s, { type: 'consent/set', patch: { stats: false, partners: false } });
  assert.equal(s.pid, undefined);
  assert.deepEqual(s.pendingOps, [{ type: 'forget', pid: PID }]);
  assert.equal(s.analyticsQueue.length, 0);
  s = reducer(s, { type: 'ops/done', op: { type: 'forget', pid: PID } });
  assert.equal(s.pendingOps.length, 0);
});
t('revoca solo partner: il server toglie le spese dai report partner', () => {
  let s = reducer(initialState, { type: 'consent/set', patch: { stats: true, partners: true }, newPid: PID });
  s = reducer(s, { type: 'consent/set', patch: { partners: false } });
  assert.equal(s.pid, PID);
  assert.deepEqual(s.pendingOps, [{ type: 'partnersOff', pid: PID }]);
});
t('cancella tutti i dati: anche sul server', () => {
  let s = reducer(initialState, { type: 'consent/set', patch: { stats: true }, newPid: PID });
  s = reducer(s, { type: 'data/wipe' });
  assert.equal(s.pid, undefined);
  assert.deepEqual(s.pendingOps, [{ type: 'forget', pid: PID }]);
});
t('invio confermato toglie dalla coda solo le spese ricevute', () => {
  let s = reducer(initialState, { type: 'consent/set', patch: { stats: true }, newPid: PID });
  for (const id of ['a', 'b']) {
    s = reducer(s, { type: 'item/add', item: { price: 100, qty: 1, source: 'manual' } });
    s = reducer(s, { type: 'session/finish', id });
  }
  s = reducer(s, { type: 'analytics/sent', rids: ['a'] });
  assert.deepEqual(s.analyticsQueue.map((r) => r.rid), ['b']);
});
t('migrazione v3 → v4', () => {
  const s = migrate({ schema: 3, onboarded: true, items: [], coupons: [], history: [], settings: {}, consent: { stats: true, partners: true }, analyticsQueue: [{ v: 1 }], offers: [] });
  assert.deepEqual([s.schema, s.pendingOps.length, s.analyticsQueue.length, s.pid], [4, 0, 0, undefined]);
  assert.deepEqual([s.consent.stats, s.consent.partners, s.onboarded], [false, false, false]); // riconferma con nuova informativa
});

// --- limite di spesa ---
t('limite: dentro, vicino, superato', () => {
  assert.equal(budgetStatus(2000, 5000).level, 'ok');
  assert.equal(budgetStatus(2000, 5000).left, 3000);
  assert.equal(budgetStatus(4300, 5000).level, 'near'); // 86%
  assert.equal(budgetStatus(1700, 2000).level, 'near'); // restano 3 € (< 5 €)
  const o = budgetStatus(5250, 5000);
  assert.equal(o.level, 'over');
  assert.equal(o.over, 250);
  assert.equal(o.left, 0);
  assert.equal(o.ratio, 1);
  assert.equal(budgetStatus(5000, 5000).level, 'near'); // esattamente il limite: ancora pagabile
  assert.equal(budgetStatus(0, 300).level, 'ok'); // carrello vuoto: nessun avviso
});
t('limite: avviso solo quando peggiora', () => {
  assert.ok(budgetWorsened('ok', 'near'));
  assert.ok(budgetWorsened('near', 'over'));
  assert.ok(!budgetWorsened('over', 'over'));
  assert.ok(!budgetWorsened('over', 'near'));
});
t('limite salvato nelle impostazioni e tolto', () => {
  let st = reducer(initialState, { type: 'settings/update', patch: { budget: 5000 } });
  assert.equal(st.settings.budget, 5000);
  st = reducer(st, { type: 'settings/update', patch: { budget: undefined } });
  assert.equal(st.settings.budget, undefined);
  assert.equal(migrate(JSON.parse(JSON.stringify(st))).settings.budget, undefined);
});

// --- buoni della spesa in corso ---
const mk = (id: string, extra: Partial<Coupon> = {}): Coupon => ({
  id,
  name: `Buono ${id}`,
  minSpend: 3000,
  kind: 'amount',
  value: 500,
  active: true,
  ...extra,
});
t('buoni scelti per la spesa: «Non oggi» li esclude', () => {
  const list = [mk('a'), mk('b')];
  assert.deepEqual(couponsForCart(list, undefined, ['b']).map((c) => c.id), ['a']);
  let st = { ...initialState, coupons: list, items: [{ id: 'i', price: 3500, qty: 1, createdAt: 0 } as any] };
  st = reducer(st, { type: 'cart/toggleCoupon', id: 'a' });
  assert.deepEqual(st.skipCoupons, ['a']);
  st = reducer(st, { type: 'cart/toggleCoupon', id: 'a' });
  assert.deepEqual(st.skipCoupons, []);
  st = reducer(st, { type: 'cart/toggleCoupon', id: 'b' });
  // escluso b: si applica a
  st = reducer(st, { type: 'session/finish', id: 's1', markUsed: true });
  assert.equal(st.history[0].discount, 500);
  assert.deepEqual(st.history[0].couponsUsed, ['Buono a']);
  const a = st.coupons.find((c) => c.id === 'a')!;
  const b = st.coupons.find((c) => c.id === 'b')!;
  assert.equal(a.active, false);
  assert.ok(a.usedOn);
  assert.equal(b.active, true);
  assert.equal(b.usedOn, undefined);
  assert.deepEqual(st.skipCoupons, []);
});
t('fine spesa senza segnare usato: il buono resta attivo', () => {
  let st = { ...initialState, coupons: [mk('a')], items: [{ id: 'i', price: 3500, qty: 1, createdAt: 0 } as any] };
  st = reducer(st, { type: 'session/finish', id: 's1' });
  assert.equal(st.coupons[0].active, true);
});
t('avviso buono sbloccato una sola volta', () => {
  const a = mk('a');
  const b = mk('b');
  assert.deepEqual(newlyUnlocked([], [a]).map((c) => c.id), ['a']);
  assert.deepEqual(newlyUnlocked(['a'], [a, b]).map((c) => c.id), ['b']);
  assert.equal(newlyUnlocked(['a', 'b'], [a, b]).length, 0);
});
t('lista buoni ordinata per stato e scadenza', () => {
  const today = new Date(2026, 10, 25);
  const list = [
    mk('usato', { active: false, usedOn: '2026-11-20' }),
    mk('scaduto', { expiresOn: '2026-11-01' }),
    mk('spento', { active: false }),
    mk('futuro', { startsOn: '2026-12-01' }),
    mk('lontano', { expiresOn: '2026-12-31' }),
    mk('vicino', { expiresOn: '2026-11-27' }),
  ];
  assert.deepEqual(sortCoupons(list, today).map((c) => c.id), ['vicino', 'lontano', 'futuro', 'spento', 'scaduto', 'usato']);
  assert.equal(couponState(list[0], today), 'used');
  assert.equal(couponState(list[3], today), 'upcoming');
});

// --- configurazione a distanza: aggiornamento obbligatorio e spazi sponsorizzati ---
t('aggiornamento: obbligatorio, suggerito, mai senza versione nota', () => {
  const c = parseRemoteConfig({ minVersionCode: 15, latestVersionCode: 18 });
  assert.equal(updateNeed(14, c), 'force');
  assert.equal(updateNeed(15, c), 'suggest');
  assert.equal(updateNeed(18, c), null);
  assert.equal(updateNeed(null, c), null);
  assert.equal(updateNeed(14, parseRemoteConfig('rotto')), null);
  assert.equal(parseRemoteConfig({ updateUrl: 'http://non-sicuro' }).updateUrl.startsWith('https://github.com'), true);
});
t('spazio sponsorizzato: spento di base, date, insegna, uno solo', () => {
  const raw = {
    ads: {
      enabled: true,
      items: [
        { id: 'a', advertiser: 'Forno', title: 'Pane', startsOn: '2026-12-01', endsOn: '2026-12-31' },
        { id: 'b', advertiser: 'Conad X', title: 'Solo Conad', chain: 'Conad' },
        { id: 'c', advertiser: 'Senza titolo' },
        { id: 'd', advertiser: 'Link', title: 'Insicuro', url: 'javascript:alert(1)' },
      ],
    },
  };
  const c = parseRemoteConfig(raw);
  assert.equal(c.sponsored.length, 3);
  assert.equal(c.sponsored.find((x) => x.id === 'd')!.url, undefined);
  const dic = new Date(2026, 11, 10);
  assert.equal(pickSponsored(c, 'conad', dic)!.id, 'b');
  assert.notEqual(pickSponsored(c, 'Coop', dic)!.id, 'b');
  assert.equal(pickSponsored(parseRemoteConfig({ ads: { enabled: true, items: [raw.ads.items[0]] } }), undefined, new Date(2027, 0, 5)), null);
  assert.equal(pickSponsored(parseRemoteConfig({ ...raw, ads: { ...raw.ads, enabled: false } }), 'Conad', dic), null);
});

// --- cartellini elettronici a segmenti (Conad/Hanshow): euro grandi + centesimi piccoli senza virgola ---
const esl = (lines: string[]) => {
  const c = extractPriceCandidates(lines);
  return { top: c.filter((x) => !x.isUnitPrice)[0]?.cents, auto: pickConfidentPrice(c)?.cents };
};
t('cartellino elettronico: "279" con 11,63 €/kg e 240 g → 2,79 automatico', () => {
  const r = esl(['240 g', '11', '63', '€', '/Kg', '279', '€', 'RIGAT.100% F.PISELL.PER SCELTA G240', '8054890580939', 'R 80237510 IMB.12/1']);
  assert.equal(r.top, 279);
  assert.equal(r.auto, 279);
});
t('cartellino elettronico: euro e centesimi su righe diverse', () => {
  assert.equal(esl(['1163', '€/Kg', '2', '79', '€', 'LACCETTTI 100% F.LENT.PER SCEL.G240']).auto, 279);
  assert.equal(esl(['11 63 2 79', '€ €', '/Kg', 'RIGAT.100% F.PISELL.PER SCELTA G240']).auto, 279);
});
t('cartellino elettronico: cifre lette come lettere + confezione 6x33cl', () => {
  assert.equal(esl(['1 31', '€', 'Z 59', '€x', 'COLA ZERO ZUCCHERI CONAD CL33X6 LAT', '8003170074606']).auto, 259);
  assert.equal(esl(['6x33cl', '131', '259', '€x', 'COLA ZERO ZUCCHERI CONAD CL33X6 LAT']).auto, 259);
});
t('prezzo grande illeggibile: calcolato da €/kg × peso, ma da confermare', () => {
  const r = esl(['11 63', '€/Kg', 'RIGAT.100% F.PISELL.PER SCELTA G240', '8054890580939']);
  assert.equal(r.top, 279);
  assert.equal(r.auto, undefined);
});
t('quantità dal nome del cartellino', () => {
  assert.deepEqual(extractQuantities(['COLA ZERO CL33X6 LAT']), [1.98]);
  assert.deepEqual(extractQuantities(['RIGAT. G240']), [0.24]);
  assert.deepEqual(extractQuantities(['Acqua 1,5 L']), [1.5]);
});
t('nome dal cartellino elettronico (con «100%» nel nome)', () => {
  assert.equal(extractProductName(['HANSHOW', '1163', '€/Kg', '279', 'RIGAT.100% F.PISELL.PER SCELTA G240', '8054890580939']), 'Rigatoni 100% f. piselli per scelta 240g');
});

t('nome: abbreviazioni con il punto e unità davanti al numero', () => {
  assert.equal(extractProductName(['SANTAL ZERO ML250 MIRTILLO PET', '8002580320396']), 'Santal zero 250ml mirtillo');
  assert.equal(extractProductName(['PROSC.COTTO ALTA QUALITA G120', '8001234567890']), 'Prosciutto cotto alta qualita 120g');
});
t("nome: scarta indirizzi web e sceglie la riga prima dell'EAN", () => {
  const n = extractProductName(['www.sito.it/wp-content/foto.jpg', 'Cerca', 'CAFFE SPLENDID CLASSICO', 'KG 0,250', 'EAN 8001234567890']);
  assert.equal(n, 'Caffe splendid classico');
});
t('prezzo: «,69» senza zero, «Euro al l2,76» = 2,76 al litro', () => {
  const c = extractPriceCandidates(['NGO MIX I', ',69', 'Euro al l2,76', 'SANTAL ZERO ML250 MIRTILLO PET', 'EAN 8002580320396', '€', '0,69']);
  assert.equal(pickConfidentPrice(c)?.cents, 69);
  assert.ok(c.some((x) => x.cents === 276 && x.isUnitPrice));
});
t('prezzo: O e l letti al posto di 0 e 1', () => {
  assert.equal(extractPriceCandidates(['O,99 €'])[0].cents, 99);
  assert.equal(extractPriceCandidates(['l,29 €'])[0].cents, 129);
});

// --- condivisione e recensione ---
t('recensione: dopo 3 spese, poi non prima di 120 giorni', () => {
  const now = new Date(2026, 11, 1);
  assert.equal(shouldAskReview(2, undefined, now), false);
  assert.equal(shouldAskReview(3, undefined, now), true);
  assert.equal(shouldAskReview(9, new Date(2026, 10, 1).toISOString(), now), false);
  assert.equal(shouldAskReview(9, new Date(2026, 6, 1).toISOString(), now), true);
});
t('messaggi di condivisione con link e importo', () => {
  assert.ok(inviteMessage('https://x.it').endsWith('https://x.it'));
  assert.ok(savedMessage(500, 'https://x.it').includes('5,00'));
});
t('fine spesa «Salva, non usato»: nessuno sconto salvato', () => {
  const c = { id: 'a', name: 'Buono a', minSpend: 1000, kind: 'amount' as const, value: 500, active: true };
  let st = { ...initialState, coupons: [c], items: [{ id: 'i', price: 3500, qty: 1, createdAt: 0 } as any] };
  st = reducer(st, { type: 'session/finish', id: 's1', markUsed: false });
  assert.equal(st.history[0].discount, 0);
  assert.equal(st.history[0].toPay, 3500);
  assert.equal(st.coupons[0].active, true);
});

// --- buoni uguali (copie) e lettura del buono dalla foto ---
const coopBuono = (id: string, extra: Partial<Coupon> = {}): Coupon => ({
  id, name: 'Buono 5 €', minSpend: 1500, kind: 'amount', value: 500, active: true,
  scope: { kind: 'privateLabel' }, chain: 'Coop', ...extra,
});
const plCart = (cents: number) => [{ id: 'p', price: cents, qty: 1, createdAt: 0, privateLabel: true } as any];
t('2 buoni uguali «5 € su 15 €»: servono 30 € per usarli entrambi', () => {
  for (const stack of [false, true]) {
    assert.equal(computeCouponProgress([coopBuono('1'), coopBuono('2')], plCart(1600), stack).discount, 500);
    assert.equal(computeCouponProgress([coopBuono('1'), coopBuono('2')], plCart(3100), stack).discount, 1000);
  }
  // stesso risultato con un solo buono e 2 copie
  const p = computeCouponProgress([coopBuono('x', { copies: 2 })], plCart(2000), false);
  assert.equal(p.discount, 500);
  assert.equal(p.scoped[0].copiesUsable, 1);
  assert.equal(p.scoped[0].missing, 1000);
  assert.equal(computeCouponProgress([coopBuono('x', { copies: 3 })], plCart(5000), false).discount, 1500);
});
t('fine spesa con 2 copie usate su 3: ne resta 1 attiva', () => {
  let st = { ...initialState, coupons: [coopBuono('x', { copies: 3 })], items: plCart(3200) };
  st = reducer(st, { type: 'session/finish', id: 's', markUsed: true });
  assert.equal(st.history[0].discount, 1000);
  assert.deepEqual(st.history[0].couponsUsed, ['Buono 5 € ×2']);
  assert.equal(st.coupons[0].active, true);
  assert.equal(st.coupons[0].copies, 1);
});
t('foto del buono Coop: valore, minimo, date, marchio, insegna, codice', () => {
  const d = parseCouponText(
    ['BUONO SCONTO', 'DA CONSERVARE', '5', '€', 'BUONO SCONTO', 'DA USARE SU UNA', 'SPESA MINIMA DI 15€', 'IN PRODOTTI COOP',
      'Nei negozi Coop Alleanza 3.0', 'Dal 23/11 al 29/11/2026', 'DI PRODOTTI A MARCHIO COOP', 'Massimo 3 buoni in una spesa',
      '(sconto massimo 15€ su 45€).', 'Non cumulabile con altri buoni', '68510014000000145'],
    ['Conad', 'Coop'],
    new Date(2026, 10, 29),
  );
  assert.equal(d.value, 500);
  assert.equal(d.kind, 'amount');
  assert.equal(d.minSpend, 1500);
  assert.equal(d.startsOn, '2026-11-23');
  assert.equal(d.expiresOn, '2026-11-29');
  assert.equal(d.privateLabel, true);
  assert.equal(d.chain, 'Coop');
  assert.equal(d.maxPerSpesa, 3);
  assert.equal(d.code, '68510014000000145');
});
t('foto del buono: percentuale e «valido fino al»', () => {
  const d = parseCouponText(['Buono sconto 10%', 'su una spesa di almeno 30 euro', 'valido fino al 15/12/2026'], [], new Date(2026, 10, 1));
  assert.equal(d.kind, 'percent');
  assert.equal(d.value, 10);
  assert.equal(d.minSpend, 3000);
  assert.equal(d.expiresOn, '2026-12-15');
});

console.log(`\n${passed} test superati`);
