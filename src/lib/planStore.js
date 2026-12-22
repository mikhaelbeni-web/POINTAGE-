// ============================================================
// planStore.js — Base (Supabase) : plannings, déclarations de pause, compteurs.
//
// RÈGLE ABSOLUE : rien ici ne se trouve dans le parcours de pointage.
// badgePunch (store.js) n'écrit que le pointage ; ce module lit et écrit
// d'AUTRES documents, en arrière-plan ou depuis l'administration.
//
// Un planning, une déclaration de pause et une ligne de compteur sont rattachés
// au SALARIÉ et à la DATE (pas au magasin de la tablette) : un salarié qui badge
// dans un autre magasin garde le même planning, et son jour n'est jamais compté deux fois.
//
// Collections (id = {salarié}_{date}) :
//  plannings           horaires prévus (saisis à la main) ; siteId = magasin de rattachement
//  breakDeclarations   déclaration de pause faite au départ (une par jour)
//  pauseLedger         ligne calculée du jour (jamais incrémentée) ; siteId = magasin du pointage
// Collections (id automatique) :
//  planningHistory     avant / après de chaque modification + conséquences
//  ledgerHistory       trace de chaque changement d'une ligne du compteur
// Le compteur = somme des lignes pauseLedger : recalculable à tout moment,
// aucun double comptage possible.
// ============================================================
import { getDoc, queryDocs, setDoc, watchQuery, serverTimestamp, runTransaction, writeBatch, newId, toMs } from "./db";
import { getSettings, saveSettings, recomputeDayDoc } from "./store";
import { computePlanDay, hasPlanning, repeatMonthPlans, monthRange, addDays, dateToStr } from "./planLogic";

export const dayKey = (empId, date) => `${empId}_${date}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const isOffline = () => typeof navigator !== "undefined" && navigator.onLine === false;
const ms = (t) => toMs(t);

// ---------- Lecture ----------
// Pointeuse : UN seul écouteur (jour courant), gardé en copie locale sur la tablette. Au moment
// du départ, la décision « planning ou non » est donc locale : aucune lecture réseau
// dans le parcours de pointage. (Un seul jour de plannings, jamais le calendrier complet.)
export function watchPlanningsDate(date, cb) {
  return watchQuery("plannings", [["date", "==", date]], cb, { cacheKey: `plannings_${date}`, onError: () => cb(null) });
}

/** Plannings d'une plage de dates (écran administration). Filtre par date seulement : index automatique. */
export function watchPlanningsRange(from, to, cb) {
  return watchQuery("plannings", [["date", ">=", from], ["date", "<=", to]], cb);
}

/** Plannings d'une plage de dates ; empIds (facultatif) limite la lecture à ces salariés. */
async function getPlannings(from, to, empIds = null) {
  return queryDocs("plannings", [...(empIds ? [["employeeId", "in", empIds]] : []), ["date", ">=", from], ["date", "<=", to]]);
}

export async function getLedgerRows(empId) {
  return (await queryDocs("pauseLedger", [["employeeId", "==", empId]])).sort((a, b) => a.date.localeCompare(b.date));
}
export async function getLedgerHistory(ledgerId) {
  return (await queryDocs("ledgerHistory", [["ledgerId", "==", ledgerId]])).sort((a, b) => (a.atMs || 0) - (b.atMs || 0));
}
export async function getPlanningHistory(empId) {
  return (await queryDocs("planningHistory", [["employeeId", "==", empId]])).sort((a, b) => (b.atMs || 0) - (a.atMs || 0));
}

// ---------- Écriture d'un planning (modification possible à tout moment, y compris rétroactive) ----------
const clean = (p) => (p && p.state ? (p.state === "off" ? { state: "off" } : { state: "worked", start: p.start, end: p.end }) : null);

export function planningWrite(batch, planning, before, by, repeat = null) {
  const { siteId, employeeId, date } = planning;
  const id = dayKey(employeeId, date);
  const after = { morning: clean(planning.morning), evening: clean(planning.evening) };
  const prev = before ? { morning: clean(before.morning), evening: clean(before.evening) } : null;
  if (JSON.stringify(prev) === JSON.stringify(after)) return null; // rien à changer
  batch.set("plannings", id, {
    siteId: siteId || null, employeeId, date, ...after, updatedBy: by || null, updatedAt: serverTimestamp(),
  });
  const histId = newId();
  batch.set("planningHistory", histId, {
    planningId: id, siteId: siteId || null, employeeId, date, before: prev, after, by: by || null,
    atMs: Date.now(), at: serverTimestamp(), impact: null, ...(repeat ? { repeat } : {}),
  });
  return { id, histId };
}

/**
 * Enregistre un ou plusieurs plannings ({siteId, employeeId, date, morning, evening}).
 * Les pointages ne sont JAMAIS touchés. Les compteurs concernés sont recalculés ensuite,
 * jour par jour, 4 à la fois au maximum : ils n'occupent jamais la base au point de gêner
 * un pointage. Retourne { changed, recomputed }.
 */
export async function savePlannings(list, by, onProgress) {
  const changed = [];
  for (let i = 0; i < list.length; i += 150) {
    const chunk = list.slice(i, i + 150);
    const befores = await Promise.all(chunk.map((p) => getDoc("plannings", dayKey(p.employeeId, p.date))));
    const batch = writeBatch();
    chunk.forEach((p, k) => {
      const b = befores[k].exists() ? befores[k].data() : null;
      const w = planningWrite(batch, p, b, by);
      if (w) changed.push({ ...w, employeeId: p.employeeId, date: p.date });
    });
    await batch.commit();
  }
  const recomputed = await recomputeChanged(changed, by, onProgress);
  return { changed: changed.length, recomputed };
}

/** Recalcule les jours dont le planning vient de changer, 4 à la fois au maximum. */
async function recomputeChanged(changed, by, onProgress) {
  let done = 0;
  const queue = [...changed];
  const worker = async () => {
    while (queue.length) {
      const c = queue.shift();
      try {
        // Les heures du jour dépendent du planning quand la coupure est saisie en pause : on les recalcule aussi.
        try {
          const ds = await queryDocs("days", [["employeeId", "==", c.employeeId], ["date", "==", c.date]]);
          const emp = ds.some((d) => d.breakOut && d.breakIn && !d.arrival2) ? await getDoc("employees", c.employeeId) : null;
          for (const d of ds) if (emp?.exists() && d.breakOut && d.breakIn && !d.arrival2) await recomputeDayDoc(d.siteId, c.employeeId, c.date, { id: c.employeeId, ...emp.data() });
        } catch (_) { /* repris à la lecture */ }
        const r = await recomputePlanDay(c.employeeId, c.date, { reason: "planning", by });
        await setDoc("planningHistory", c.histId, { impact: r.impact }, { merge: true });
      } catch (_) { /* la ligne sera reprise par recomputeStale à l'ouverture du tableau de bord */ }
      done++; onProgress && onProgress(done, changed.length);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return done;
}

const REPEAT_ROWS = 1000; // jours lus et écrits par étape
const REPEAT_OPS = 300;   // opérations par écriture groupée (même taille que savePlannings ; délai maximum de la base : 3 s)
/**
 * Recopie un mois modèle ("2026-12") sur d'autres mois (targets, liste triée).
 * keep = true : les jours déjà remplis sont gardés ; false : ils sont remplacés (ancien planning dans l'historique).
 * Avance par étapes : relancer la même duplication après une interruption reprend où elle s'est arrêtée.
 * Un jour futur jamais calculé n'a pas de ligne de compteur : elle est créée au premier pointage. Sans cela,
 * une année de plannings ajouterait des centaines de lignes vides par salarié, relues à chaque tableau de bord.
 */
export async function repeatMonth({ month, targets, employees, keep = true, by, onProgress, shouldStop }) {
  const src = monthRange(month);
  const model = (await getPlannings(src.from, src.to, employees.map((e) => e.id))).filter(hasPlanning);
  const withModel = new Set(model.map((p) => p.employeeId));
  const staff = employees.filter((e) => withModel.has(e.id));
  const ids = staff.map((e) => e.id);
  const out = { changed: 0, kept: 0, employees: staff.length, stopped: false };
  if (!staff.length) return out;
  const repeat = { id: newId(), month, first: targets[0], last: targets[targets.length - 1], count: targets.length };
  const today = dateToStr(new Date());
  const step = Math.min(31, Math.max(7, Math.floor(REPEAT_ROWS / staff.length)));
  const steps = targets.flatMap((ym) => {
    const { from, to } = monthRange(ym), list = [];
    for (let d = from; d <= to; d = addDays(d, step)) { const last = addDays(d, step - 1); list.push([d, last < to ? last : to]); }
    return list;
  });
  for (let i = 0; i < steps.length; i++) {
    if (shouldStop && shouldStop()) { out.stopped = true; break; }
    const [from, to] = steps[i];
    onProgress && onProgress(i / steps.length, from.slice(0, 7));
    const [existing, ledger] = await Promise.all([getPlannings(from, to, ids),
      queryDocs("pauseLedger", [["employeeId", "in", ids], ["date", ">=", from], ["date", "<=", to]])]);
    const before = new Map(existing.map((p) => [p.id, p])), computed = new Set(ledger.map((l) => l.id));
    const toRecompute = [];
    let batch = writeBatch(), changed = 0;
    for (const p of repeatMonthPlans(model, staff, month, from, to)) {
      const old = before.get(dayKey(p.employeeId, p.date)) || null;
      if (keep && hasPlanning(old)) { out.kept++; continue; }
      const w = planningWrite(batch, p, old, by, repeat);
      if (!w) continue;
      changed++;
      if (p.date <= today || computed.has(w.id)) toRecompute.push({ ...w, employeeId: p.employeeId, date: p.date });
      if (batch.ops.length >= REPEAT_OPS) { await batch.commit(); batch = writeBatch(); }
    }
    await batch.commit();
    out.changed += changed;
    await recomputeChanged(toRecompute, by);
  }
  return out;
}

// ---------- Déclaration de pause ----------
export const declarationRef = (empId, date) => dayKey(empId, date);
/** siteId = magasin de la tablette où le salarié pointe son départ. */
export function buildDeclaration({ siteId, empId, date, status, declaredMinutes, expectedMinutes, source = "badge", by = null, note = "" }) {
  return {
    siteId, employeeId: empId, date, status,
    declaredMinutes: status === "partial" ? Math.max(0, Math.round(Number(declaredMinutes) || 0)) : status === "none" ? 0 : status === "taken" ? expectedMinutes : null,
    expectedMinutesAtDeclaration: expectedMinutes, source, by, note,
    atMs: Date.now(), at: serverTimestamp(),
  };
}

/** Régularisation par la direction (oubli, panne) : conserve la trace de qui a corrigé et pourquoi. */
export async function regulariseDeclaration({ empId, date, status, declaredMinutes, by, note }) {
  const led = (await getDoc("pauseLedger", dayKey(empId, date))).data();
  const d = buildDeclaration({ siteId: led?.siteId || null, empId, date, status, declaredMinutes, expectedMinutes: led?.plannedBreakMinutes ?? led?.expectedBreakMinutes ?? 0, source: "regularisation", by, note });
  await setDoc("breakDeclarations", declarationRef(empId, date), d);
  return recomputePlanDay(empId, date, { reason: "régularisation", by });
}

// ---------- Recalcul d'une journée (jamais dans le parcours de pointage) ----------
let _planSettings = null, _planSettingsAt = 0;
async function settingsCached() {
  if (_planSettings && Date.now() - _planSettingsAt < 60000) return _planSettings;
  _planSettings = await getSettings(); _planSettingsAt = Date.now();
  return _planSettings;
}
export function invalidatePlanSettings() { _planSettings = null; }

const SIG_KEYS = ["plannedWorkMinutes", "expectedBreakMinutes", "actualWorkMinutes", "overtimeMinutes", "undertimeMinutes", "arrivalDeltaMinutes", "departureDeltaMinutes", "declarationStatus", "declaredBreakMinutes", "missingBreakMinutes", "extraBreakMinutes", "deltaBreakMinutes", "counted", "state"];
const sig = (r) => JSON.stringify(SIG_KEYS.map((k) => (r ? r[k] ?? null : null)));

/** Un salarié peut avoir un jour par magasin : on garde la 1re arrivée, le dernier départ et la pause du jour qui en a une. */
function mergeDays(list) {
  if (!list.length) return null;
  const min = (k) => list.map((d) => ms(d[k])).filter((x) => x != null).reduce((a, b) => (a == null || b < a ? b : a), null);
  const max = (k) => list.map((d) => ms(d[k])).filter((x) => x != null).reduce((a, b) => (a == null || b > a ? b : a), null);
  const withBreak = list.find((d) => d.breakOut && d.breakIn);
  const split = list.find((d) => d.arrival2);
  return {
    arrival: min("arrival"), departure: max("departure"), breakOut: withBreak?.breakOut || null, breakIn: withBreak?.breakIn || null,
    // Journée coupée (2e bloc) : on garde ses heures et les pauses déclarées de chaque bloc.
    ...(split ? { arrival2: split.arrival2, departure2: split.departure2 || null,
      breakOut2: split.breakOut2 || null, breakIn2: split.breakIn2 || null, breakDecl1: split.breakDecl1 ?? null, breakDecl2: split.breakDecl2 ?? null } : {}),
  };
}

/**
 * Recalcule la ligne pauseLedger d'un salarié pour un jour. Transaction : lit pointage(s), planning,
 * déclaration et ancienne ligne, puis ÉCRIT la nouvelle ligne (remplacement, pas incrément) :
 * exécuter deux fois donne le même résultat. N'écrit jamais dans days, punches, breakDeclarations.
 */
export async function recomputePlanDay(empId, date, { reason = "calcul", by = null } = {}) {
  if (isOffline()) throw new Error("hors-ligne");
  const settings = await settingsCached();
  const empSnap = await getDoc("employees", empId);
  const emp = empSnap.exists() ? { id: empId, ...empSnap.data() } : { id: empId };
  const id = dayKey(empId, date);
  const findDayRefs = async () => (await queryDocs("days", [["employeeId", "==", empId], ["date", "==", date]])).map((d) => ({ path: `days/${d.id}`, id: d.id }));
  // Une transaction ne peut pas faire de requête : les jours sont listés avant, puis relus dedans. Si un pointage
  // crée un jour entre-temps, la liste utilisée serait périmée (même après un nouvel essai de la transaction) :
  // on vérifie donc après coup et on recommence si la liste a changé.
  let dayRefs = await findDayRefs();
  let result;
  for (let pass = 0; pass < 3; pass++) {
    result = await recomputeOnce(dayRefs);
    const now = await findDayRefs();
    if (now.length === dayRefs.length && now.every((r) => dayRefs.some((q) => q.path === r.path))) break;
    dayRefs = now;
  }
  return result;

  async function recomputeOnce(dayRefs) {
  let result;
  await runTransaction(async (tx) => {
    const [pl, dc, lg, ...dys] = await Promise.all([
      tx.get("plannings", id), tx.get("breakDeclarations", id), tx.get("pauseLedger", id),
      ...dayRefs.map((r) => tx.get("days", r.id)),
    ]);
    const dayDocs = dys.filter((d) => d.exists()).map((d) => d.data());
    const planning = pl.exists() ? pl.data() : null;
    const row = computePlanDay({ planning, day: mergeDays(dayDocs), declaration: dc.exists() ? dc.data() : null, emp, settings, date });
    const prev = lg.exists() ? lg.data() : null;
    const siteId = dayDocs[0]?.siteId || planning?.siteId || emp.siteId || null;
    const changed = sig(prev) !== sig(row);
    // Une ligne sans planning ni déclaration n'a pas de raison d'exister.
    if (!row.hasPlanning && !dc.exists()) {
      if (prev) tx.delete("pauseLedger", id);
    } else {
      tx.set("pauseLedger", id, { ...row, siteId, employeeId: empId, computedAt: serverTimestamp(), computedAtMs: Date.now() });
    }
    if (changed && (prev || row.hasPlanning || dc.exists())) {
      tx.set("ledgerHistory", newId(), {
        ledgerId: id, employeeId: empId, siteId, date, reason, by,
        before: prev ? Object.fromEntries(SIG_KEYS.map((k) => [k, prev[k] ?? null])) : null,
        after: Object.fromEntries(SIG_KEYS.map((k) => [k, row[k] ?? null])),
        atMs: Date.now(), at: serverTimestamp(),
      });
    }
    result = {
      row, changed,
      impact: {
        expectedBefore: prev ? prev.plannedBreakMinutes ?? prev.expectedBreakMinutes ?? null : null, expectedAfter: row.plannedBreakMinutes,
        deltaBefore: prev ? prev.deltaBreakMinutes ?? 0 : 0, deltaAfter: row.deltaBreakMinutes,
        plannedBefore: prev ? prev.plannedWorkMinutes ?? null : null, plannedAfter: row.plannedWorkMinutes,
      },
    };
  });
  return result;
  }
}

// File d'attente des calculs différés : au plus 3 recalculs en même temps, un seul en attente
// par journée. Une rafale de pointages ne déclenche donc jamais une rafale de transactions.
const RETRY_MS = [300, 5000, 15000, 45000, 120000];
const _queue = [];
const _queued = new Set();
let _running = 0;
const MAX_PARALLEL = 3;
function pump() {
  while (_running < MAX_PARALLEL && _queue.length) {
    const job = _queue.shift();
    _queued.delete(job.key);       // le calcul relira les données à jour au moment de s'exécuter
    _running++;
    job.run().finally(() => { _running--; pump(); });
  }
}
function schedule(empId, date, attempt, reason) {
  const key = dayKey(empId, date);
  setTimeout(() => {
    if (_queued.has(key)) return;  // déjà en file : ce passage couvrira aussi ce pointage
    _queued.add(key);
    _queue.push({ key, run: async () => {
      try { await recomputePlanDay(empId, date, { reason }); }
      catch (_) { if (attempt + 1 < RETRY_MS.length) schedule(empId, date, attempt + 1, reason); }
    } });
    pump();
  }, RETRY_MS[attempt]);
}
/** Calcul différé après un pointage. Ne bloque jamais, ne lève jamais d'erreur ; reprise automatique, sinon recomputeStale. */
export function recomputePlanInBackground(empId, date) { schedule(empId, date, 0, "pointage"); }

/**
 * Reprise après erreur : recalcule, pour les salariés donnés et un jour, les lignes manquantes ou plus
 * anciennes que le dernier pointage / la dernière modification. Appelé à l'ouverture du tableau de bord.
 */
export async function recomputeStale(empIds, date, by) {
  const wanted = new Set(empIds);
  const byDate = (c) => queryDocs(c, [["date", "==", date]]);
  const [days, plans, ledger, decls] = await Promise.all([byDate("days"), byDate("plannings"), byDate("pauseLedger"), byDate("breakDeclarations")]);
  const upd = (x) => (x ? ms(x.updatedAt) ?? x.atMs ?? 0 : 0);
  const led = Object.fromEntries(ledger.map((l) => [l.employeeId, l]));
  const ids = new Set([...days, ...plans, ...decls].map((x) => x.employeeId).filter((e) => wanted.has(e)));
  let n = 0;
  for (const empId of ids) {
    const l = led[empId];
    // Planning seul (ni pointage, ni déclaration, ni ligne) : rien à compter, la ligne naît au premier pointage.
    if (!l && ![...days, ...decls].some((x) => x.employeeId === empId)) continue;
    const newest = Math.max(
      ...days.filter((d) => d.employeeId === empId).map(upd), upd(plans.find((p) => p.employeeId === empId)), upd(decls.find((p) => p.employeeId === empId)), 0,
    );
    if (!l || (l.computedAtMs || 0) < newest) { try { await recomputePlanDay(empId, date, { reason: "reprise", by }); n++; } catch (_) { /* repris plus tard */ } }
  }
  return n;
}

/** Recalcule tout depuis les données de référence (plannings, pointages, déclarations). Idempotent. */
export async function rebuildEmployeeLedger(empId, from, to, by) {
  const [pl, dy, dc] = await Promise.all(["plannings", "days", "breakDeclarations"].map((c) =>
    queryDocs(c, [["employeeId", "==", empId]])));
  const dates = new Set([...pl, ...dy, ...dc].map((x) => x.date).filter((d) => d >= from && d <= to));
  for (const date of dates) await recomputePlanDay(empId, date, { reason: "reconstruction", by });
  return dates.size;
}

// ---------- API utilisée par les écrans (Planning, Tableau de bord) ----------
// Les écrans reçoivent un objet « api » : la vraie (base Supabase, ci-dessous) ou celle de la
// page de démonstration (mémoire, voir demoApi.js). Même interface, mêmes calculs (planLogic).
// Tout est lu par DATE seulement (index automatique) puis filtré par salarié côté écran.
const byDate = (c, date) => queryDocs(c, [["date", "==", date]]);
export const realApi = {
  getSettings,
  async saveSettings(patch) { await saveSettings(patch); invalidatePlanSettings(); },
  watchPlannings: watchPlanningsRange,
  getPlannings,
  savePlannings,
  repeatMonth,
  async getDaysRange(from, to) {
    return queryDocs("days", [["date", ">=", from], ["date", "<=", to]]);
  },
  async getDaySituations(date) {
    const [plans, days, ledger, declarations] = await Promise.all(["plannings", "days", "pauseLedger", "breakDeclarations"].map((c) => byDate(c, date)));
    return { plans, days, ledger, declarations };
  },
  /** Lignes du compteur par salarié. */
  async getBalances(empIds) {
    const by = {};
    if (!empIds.length) return by;
    const list = await queryDocs("pauseLedger", [["employeeId", "in", empIds]]);
    list.forEach(({ id: _id, ...r }) => { (by[r.employeeId] = by[r.employeeId] || []).push(r); });
    return by;
  },
  getLedgerRows,
  getLedgerHistory,
  getPlanningHistory,
  regularise: regulariseDeclaration,
  recomputeStale,
  rebuild: rebuildEmployeeLedger,
};
