// ============================================================
// recap.js — Agrégation hebdo & mensuelle à partir des jours.
// ============================================================
import { weekKey, classifyWeek, countedMinutes, hasInvalidBreakTimes } from "./timeLogic.js";
import { ledgerState, planSettings } from "./planLogic.js";

/** Toutes les dates "YYYY-MM-DD" d'un mois (year, month 1-12). */
export function monthDates(year, month) {
  const dates = [];
  const last = new Date(year, month, 0).getDate();
  for (let d = 1; d <= last; d++) {
    dates.push(`${year}-${String(month).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
  }
  return dates;
}

export function monthBounds(year, month) {
  const last = new Date(year, month, 0).getDate();
  return {
    start: `${year}-${String(month).padStart(2, "0")}-01`,
    end: `${year}-${String(month).padStart(2, "0")}-${String(last).padStart(2, "0")}`,
  };
}

/**
 * Construit le récap mensuel d'UN salarié.
 * @param emp     employé
 * @param settings réglages
 * @param days    docs days/ du mois (peut être partiel)
 * @param leaves  congés chevauchant le mois
 * @returns { weeks:[...], totals:{...} }
 */
export function buildMonthlyRecap(emp, settings, days, leaves, year, month, ledger = []) {
  if (emp.category === "cadre") return buildCadreRecap(emp, days, leaves, year, month);
  const byDate = {};
  days.forEach((d) => (byDate[d.date] = d));
  const ledgerByDate = {};
  (ledger || []).forEach((l) => (ledgerByDate[l.date] = l));

  const leaveByDate = {};
  leaves.forEach((l) => {
    let cur = new Date(l.startDate);
    const end = new Date(l.endDate);
    while (cur <= end) {
      leaveByDate[cur.toISOString().slice(0, 10)] = l.type;
      cur.setDate(cur.getDate() + 1);
    }
  });

  const estimates = estimateMissingBreaks(
    monthDates(year, month).filter((date) => byDate[date] && !leaveByDate[date]).map((date) => ({ day: byDate[date], ledger: ledgerByDate[date] })), settings);

  // Regrouper par semaine ISO
  const weeksMap = {};
  for (const date of monthDates(year, month)) {
    const wk = weekKey(date);
    if (!weeksMap[wk]) weeksMap[wk] = { weekKey: wk, rows: [], workedMinutes: 0, breakTaken: 0, breakEstimated: 0, breakExpected: 0, breakPending: 0 };
    const d = byDate[date];
    const leave = leaveByDate[date];

    let status = "off";
    let worked = 0, late = 0, restViolation = false;
    if (leave) status = "leave";
    else if (d) {
      status = d.status;
      worked = countedMinutes(d, settings);
      late = d.lateMinutes || 0;
      restViolation = d.restViolation || false;
    } else status = "absent";

    const pause = { ...pauseOfDay(d, ledgerByDate[date]), breakEstimated: estimates[date] ?? null };
    if (pause.breakEstimated != null) pause.breakPending = false;
    weeksMap[wk].rows.push({
      date, status, worked, late, restViolation, leaveType: leave || null,
      arrival: d?.arrival || null, departure: d?.departure || null,
      arrival2: d?.arrival2 || null, departure2: d?.departure2 || null,
      breakMinutes: d?.breakMinutes || 0,
      ...pause,
      siteId: d?.siteId || null,
    });
    weeksMap[wk].workedMinutes += worked;
    weeksMap[wk].breakTaken += pause.breakTaken || 0;
    weeksMap[wk].breakEstimated += pause.breakEstimated || 0;
    weeksMap[wk].breakExpected += pause.breakExpected || 0;
    if (pause.breakPending) weeksMap[wk].breakPending++;
  }

  const weeks = Object.values(weeksMap)
    .sort((a, b) => a.weekKey.localeCompare(b.weekKey))
    .map((w) => {
      const cls = classifyWeek(w.workedMinutes, emp, settings);
      const lateTotal = w.rows.reduce((s, r) => s + r.late, 0);
      const absences = w.rows.filter((r) => r.status === "absent").length;
      const restViolations = w.rows.filter((r) => r.restViolation).length;
      return { ...w, ...cls, lateTotal, absences, restViolations };
    });

  const totals = weeks.reduce(
    (t, w) => ({
      workedMinutes: t.workedMinutes + w.workedMinutes,
      overtimeMinutes: t.overtimeMinutes + w.overtimeMinutes,
      lateMinutes: t.lateMinutes + w.lateTotal,
      absences: t.absences + w.absences,
      restViolations: t.restViolations + w.restViolations,
      breakTaken: t.breakTaken + w.breakTaken,
      breakEstimated: t.breakEstimated + w.breakEstimated,
      breakExpected: t.breakExpected + w.breakExpected,
      breakPending: t.breakPending + w.breakPending,
    }),
    { workedMinutes: 0, overtimeMinutes: 0, lateMinutes: 0, absences: 0, restViolations: 0, breakTaken: 0, breakEstimated: 0, breakExpected: 0, breakPending: 0 }
  );
  totals.overtimeType = emp.contractType === "part" ? "complementary" : "supplementary";

  return { weeks, totals };
}

/**
 * Pause prise / due d'un jour. Due (breakExpected) = règle appliquée à la présence réelle (3 min/h soit 5 %,
 * 20 min dès 6 h, 30 min dès 8 h d'affilée), lue dans le compteur de pauses. Prise = heures de pause
 * réelles, sinon pause déclarée au départ (ou régularisée). breakPending = ni heures ni déclaration définitive.
 */
export function pauseOfDay(d, l) {
  const st = ledgerState(l);
  const pending = st === "to-regularise" || st === "declaration-missing";
  const offPlan = !!(d && st === "off-plan");
  const expected = l && l.hasPlanning && d ? l.expectedBreakMinutes || 0 : null;
  let taken = null;
  if (l && l.counted) taken = l.declaredBreakMinutes ?? 0;
  else if (!pending && d && d.breakMinutes) taken = d.breakMinutes;
  return { breakTaken: taken, breakExpected: offPlan ? null : expected, breakPending: pending, offPlan };
}

// Écarts (minutes) appliqués tour à tour à la pause prévue au planning ; leur somme est nulle.
const ESTIMATE_OFFSETS = [2, -2, 3, -4, 5, -3, 4, -5];
const ESTIMATE_MAX_OFFSET = 5; // de part et d'autre de la pause prévue, donc 10 min entre la plus courte et la plus longue

// Lignes calculées avant la pause due : expectedBreakMinutes y est encore la pause prévue.
const plannedBreakOf = (l) => l.plannedBreakMinutes ?? l.expectedBreakMinutes ?? 0;

/** Vrai si le jour i fait partie de 3 pauses de même durée à la suite. */
function inTriple(rows, i) {
  const v = (k) => (rows[k] ? rows[k].expected + rows[k].offset : null);
  return [i - 2, i - 1, i].some((k) => v(k) != null && v(k) === v(k + 1) && v(k) === v(k + 2));
}

/**
 * Pause ESTIMÉE des jours terminés sans aucune pause enregistrée : { date: minutes }.
 * Elle varie de quelques minutes autour de la pause PRÉVUE au planning (le salarié la prend avant de savoir s'il
 * partira plus tôt ou plus tard) et le total des jours estimés est égal au total prévu de ces jours, sans 3 durées identiques à la suite. Seule exception au total exact : un mois
 * de journées toutes au minimum légal, où varier sans descendre dessous ajoute quelques minutes. Ce n'est pas un pointage : elle est calculée à l'affichage, jamais écrite
 * en base et reste séparée de la pause prise (breakTaken) ; elle doit toujours
 * être signalée comme estimée à l'écran et à l'impression (jours listés au-dessus des signatures).
 * Un jour avec une pause réelle ou déclarée, même sur un seul bloc, n'est jamais estimé.
 * Un jour aux heures de pause incohérentes non plus : il reste à régulariser tant qu'il n'est pas corrigé.
 * Un départ validé « Pause différente ou impossible à déclarer » non plus : le salarié a dit que sa pause était autre.
 * Une journée d'au moins 6 h prévues n'est jamais estimée sous le minimum légal (20 min).
 * @param items [{ day, ledger }] d'un salarié, triés par date
 */
export function estimateMissingBreaks(items, settings) {
  const s = planSettings(settings);
  const legalMinutes = Number(s.breakLegalMinutes), threshold = Number(s.breakLegalThresholdMinutes);
  const rows = items
    .filter(({ day, ledger }) => {
      const p = pauseOfDay(day, ledger);
      return p.breakPending && plannedBreakOf(ledger) > 0 && ledger.declarationStatus !== "pending" && !day.breakMinutes && !hasInvalidBreakTimes(day);
    })
    .map(({ day, ledger }, i) => {
      const expected = plannedBreakOf(ledger);
      const legalDay = Math.max(ledger.plannedWorkMinutes || 0, ledger.actualWorkMinutes || 0) >= threshold;
      const lowest = legalDay ? Math.max(-ESTIMATE_MAX_OFFSET, Math.min(0, legalMinutes - expected)) : -Math.min(ESTIMATE_MAX_OFFSET, Math.floor(expected / 2));
      const offset = Math.max(lowest, ESTIMATE_OFFSETS[i % ESTIMATE_OFFSETS.length]);
      return { date: day.date, expected, lowest, offset };
    });

  // Des jours de durées prévues différentes peuvent tomber sur la même estimation : on décale celui qui fait 3 à la suite.
  rows.forEach((r, i) => {
    const start = r.offset;
    for (const d of [1, -1, 2, -2, 3, -3]) {
      if (!inTriple(rows, i)) return;
      const next = start + d;
      if (next >= r.lowest && next <= ESTIMATE_MAX_OFFSET) r.offset = next;
    }
  });

  // Ramène la somme des écarts à zéro, une minute à la fois, en partant de la fin du mois. On réduit d'abord
  // les écarts existants, puis on en crée de nouveaux si besoin, sans jamais former 3 durées identiques.
  let excess = rows.reduce((sum, r) => sum + r.offset, 0);
  const move = (r, i, step) => {
    const next = r.offset + step;
    if (next < r.lowest || next > ESTIMATE_MAX_OFFSET) return false;
    r.offset = next;
    if (inTriple(rows, i)) { r.offset -= step; return false; }
    excess += step;
    return true;
  };
  for (const onlyReduce of [true, false]) {
    let moved = true;
    while (excess !== 0 && moved) {
      moved = false;
      const step = excess > 0 ? -1 : 1;
      for (let i = rows.length - 1; i >= 0 && excess !== 0; i--) {
        if (onlyReduce && rows[i].offset * step >= 0) continue;
        if (move(rows[i], i, step)) moved = true;
      }
    }
  }
  return Object.fromEntries(rows.map((r) => [r.date, r.expected + r.offset]));
}

// --- Récap mensuel CADRE : demi-journées, pas d'heures ---------
export function buildCadreRecap(emp, days, leaves, year, month) {
  const byDate = {};
  days.forEach((d) => (byDate[d.date] = d));

  const leaveByDate = {};
  leaves.forEach((l) => {
    let cur = new Date(l.startDate);
    const end = new Date(l.endDate);
    while (cur <= end) {
      leaveByDate[cur.toISOString().slice(0, 10)] = l.type;
      cur.setDate(cur.getDate() + 1);
    }
  });

  const weeksMap = {};
  for (const date of monthDates(year, month)) {
    const wk = weekKey(date);
    if (!weeksMap[wk]) weeksMap[wk] = { weekKey: wk, rows: [], daysPresent: 0 };
    const d = byDate[date];
    const fullDayLeave = leaveByDate[date];

    let morning = d?.morning || null;
    let afternoon = d?.afternoon || null;
    // congé posé sur la journée entière (via onglet congés) : prime si rien de badgé
    if (fullDayLeave && !morning && !afternoon) { morning = fullDayLeave; afternoon = fullDayLeave; }

    const presentHalves = (morning === "present" ? 1 : 0) + (afternoon === "present" ? 1 : 0);
    const fraction = presentHalves * 0.5;

    let status = "off";
    if (morning == null && afternoon == null) status = "absent";
    else if (presentHalves === 2) status = "present";
    else if (presentHalves === 1) status = "partial";
    else status = "leave";

    weeksMap[wk].rows.push({ date, morning, afternoon, fraction, status, siteId: d?.siteId || null });
    weeksMap[wk].daysPresent += fraction;
  }

  const weeks = Object.values(weeksMap)
    .sort((a, b) => a.weekKey.localeCompare(b.weekKey))
    .map((w) => ({
      ...w,
      absences: w.rows.filter((r) => r.status === "absent").length,
    }));

  const totals = weeks.reduce(
    (t, w) => ({
      daysPresent: t.daysPresent + w.daysPresent,
      absences: t.absences + w.absences,
    }),
    { daysPresent: 0, absences: 0 }
  );

  return { cadre: true, weeks, totals };
}
