// ============================================================
// timeLogic.js — Logique métier PURE (aucune dépendance externe)
// Toutes les durées sont en MINUTES entières.
// Les instants (badges) sont des Date JS ou des timestamps ms.
// ============================================================

export const DAY_MS = 24 * 60 * 60 * 1000;

// --- Conversions d'affichage --------------------------------

/** minutes -> "36h75" façon convention (centièmes) OU "36h45" horaire réel ?
 *  Ici on garde le format HORAIRE VRAI "HHhMM" (ex. 2205 -> "36h45").
 *  36h75 de la convention = 36h45min réelles. On documente les deux. */
export function minutesToHHhMM(min) {
  if (min == null || isNaN(min)) return "—";
  const sign = min < 0 ? "-" : "";
  const m = Math.abs(Math.round(min));
  const h = Math.floor(m / 60);
  const r = m % 60;
  return `${sign}${h}h${String(r).padStart(2, "0")}`;
}

/** "09:00" + date "2026-09-03" -> Date locale */
export function timeOnDate(dateStr, hhmm) {
  if (!hhmm) return null;
  const [h, m] = hhmm.split(":").map(Number);
  const [Y, Mo, D] = dateStr.split("-").map(Number);
  return new Date(Y, Mo - 1, D, h, m, 0, 0);
}

function toMs(t) {
  if (t == null) return null;
  if (t instanceof Date) return t.getTime();
  if (typeof t?.toMillis === "function") return t.toMillis(); // Firestore Timestamp
  if (typeof t === "number") return t;
  return new Date(t).getTime();
}

// --- Numéro de semaine ISO (lundi->dimanche) ----------------

/** Retourne {year, week} ISO 8601 pour une date "YYYY-MM-DD". */
export function isoWeek(dateStr) {
  const [Y, M, D] = dateStr.split("-").map(Number);
  const d = new Date(Date.UTC(Y, M - 1, D));
  const dayNum = d.getUTCDay() || 7; // dim=0 -> 7
  d.setUTCDate(d.getUTCDate() + 4 - dayNum); // jeudi de la semaine
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((d - yearStart) / DAY_MS + 1) / 7);
  return { year: d.getUTCFullYear(), week };
}

export function weekKey(dateStr) {
  const { year, week } = isoWeek(dateStr);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

/** jour ISO : lundi=1 ... dimanche=7 */
export function isoWeekday(dateStr) {
  const [Y, M, D] = dateStr.split("-").map(Number);
  const dow = new Date(Y, M - 1, D).getDay(); // dim=0..sam=6
  return dow === 0 ? 7 : dow;
}

// --- Calcul d'une journée -----------------------------------

/**
 * Heures d'un bloc [arrivée, départ pause, retour pause, départ] en ms. Si le départ est avant l'arrivée,
 * la vacation passe minuit : les heures plus petites que l'arrivée sont celles du lendemain.
 */
function blockTimes(...times) {
  const [a, o, i, d] = times.map(toMs);
  const overnight = a != null && d != null && d < a;
  return [a, o, i, d].map((t) => (overnight && t != null && t < a ? t + DAY_MS : t));
}

/**
 * Minutes de pause d'un bloc ; null si une heure de pause manque ou si les heures sont incohérentes
 * (retour avant le départ en pause, pause hors de la présence) : aucune durée ne peut en être déduite.
 */
function breakLength(arrival, out, back, departure) {
  const [a, o, i, d] = blockTimes(arrival, out, back, departure);
  if (o == null || i == null) return null;
  if (i < o || (a != null && o < a) || (d != null && i > d)) return null;
  return Math.round((i - o) / 60000);
}

/** Pause horodatée de chaque bloc d'une journée coupée : [bloc 1, bloc 2], null = pas d'heures de pause exploitables. */
export function blockBreakMinutes(p) {
  return [breakLength(p?.arrival, p?.breakOut, p?.breakIn, p?.departure), breakLength(p?.arrival2, p?.breakOut2, p?.breakIn2, p?.departure2)];
}

/** Vrai si des heures de pause sont enregistrées mais incohérentes : le jour est à corriger, jamais à estimer. */
export function hasInvalidBreakTimes(p) {
  if (!p) return false;
  const [b1, b2] = blockBreakMinutes(p);
  return (p.breakOut != null && p.breakIn != null && b1 == null) || (p.breakOut2 != null && p.breakIn2 != null && b2 == null);
}

/**
 * Première heure saisie dans le désordre : { key, before } = l'heure key est avant l'heure before, qui devrait
 * la précéder. null si tout est dans l'ordre. Un départ avant l'arrivée reste accepté (vacation passant minuit).
 */
export function findTimeOrderError(times) {
  const blocks = [["arrival", "breakOut", "breakIn", "departure"], ["arrival2", "breakOut2", "breakIn2", "departure2"]];
  for (const keys of blocks) {
    const values = blockTimes(...keys.map((k) => times[k]));
    let prev = -1;
    for (let n = 0; n < keys.length; n++) {
      if (values[n] == null) continue;
      if (prev >= 0 && values[n] < values[prev]) return { key: keys[n], before: keys[prev] };
      prev = n;
    }
  }
  const [arrival, departure, arrival2] = [times.arrival, times.departure, times.arrival2].map(toMs);
  const overnight = arrival != null && departure != null && departure < arrival;
  if (arrival2 != null && departure != null && !overnight && arrival2 < departure) return { key: "arrival2", before: "departure" };
  return null;
}

/**
 * Calcule les métriques d'une journée à partir des badges bruts.
 * @param {Object} p  { arrival, breakOut, breakIn, departure } (Date|ts|null) + 2e bloc { arrival2, breakOut2, breakIn2, departure2 }
 * @param {Object} emp { plannedStart, plannedEnd, contractType }
 * @param {Object} settings { lateToleranceMinutes }
 * @param {string} dateStr "YYYY-MM-DD"
 * @returns métriques jour
 */
export function computeDay(p, emp, settings, dateStr) {
  const arrival = toMs(p.arrival);
  let departure = toMs(p.departure);

  // Défense minuit : si départ < arrivée, la vacation a traversé minuit.
  if (arrival != null && departure != null && departure < arrival) {
    departure += DAY_MS;
  }

  // Journée COUPÉE : 2e bloc (arrivée2/départ2). Le temps entre les deux blocs n'est
  // ni de la présence ni du travail. Pause de chaque bloc : ses heures de pause si elles
  // existent (breakOut/breakIn, breakOut2/breakIn2), sinon la pause déclarée avant le
  // départ (breakDecl1, breakDecl2, en minutes). Jamais les deux : ce serait la même pause.
  const arrival2 = toMs(p.arrival2);
  let departure2 = toMs(p.departure2);
  if (arrival2 != null && departure2 != null && departure2 < arrival2) departure2 += DAY_MS;
  const split = arrival2 != null;

  const [break1, break2] = blockBreakMinutes(p);
  const breakMinutes = split
    ? (break1 ?? (Number(p.breakDecl1) || 0)) + (break2 ?? (Number(p.breakDecl2) || 0))
    : break1 ?? 0;

  // Amplitude = présence totale (départ - arrivée), pause INCLUSE. Journée coupée : somme des blocs.
  const blockMin = (a, d) => (a != null && d != null ? Math.max(0, Math.round((d - a) / 60000)) : 0);
  const complete = split ? departure2 != null && departure != null : departure != null;
  let spanMinutes = 0;
  if (arrival != null && departure != null) spanMinutes = blockMin(arrival, departure);
  if (split) spanMinutes += blockMin(arrival2, departure2);

  // Temps de travail = amplitude - pause. La pause est TOUJOURS déduite.
  let workedMinutes = 0;
  if (arrival != null && complete) {
    workedMinutes = Math.max(0, spanMinutes - breakMinutes);
  }

  // Alerte amplitude maximale (ex. 12h). Sur la présence, pas le travail.
  const maxSpan = settings.maxSpanMinutes ?? 720;
  const spanViolation = spanMinutes > maxSpan;

  // Retard vs horaire prévu, avec tolérance
  let lateMinutes = 0;
  if (arrival != null && emp.plannedStart) {
    const planned = timeOnDate(dateStr, emp.plannedStart).getTime();
    const tol = settings.lateToleranceMinutes ?? 0;
    lateMinutes = Math.max(0, Math.round((arrival - planned) / 60000) - tol);
  }

  // Statut
  let status;
  // Pas de planning : un pointage d'arrivée = le salarié travaille ce jour, sinon absent.
  if (arrival != null && complete) status = "present";
  else if (arrival != null) status = "incomplete";
  else status = "absent";

  return { workedMinutes, breakMinutes, spanMinutes, spanViolation, lateMinutes, status };
}

// --- Journée d'un CADRE : demi-journées, pas d'heures ---------
// morning / afternoon : "present" | <leaveType> | null (non saisi)
export function computeCadreDay(halfDays, emp, dateStr) {
  const m = halfDays.morning || null;
  const a = halfDays.afternoon || null;

  const presentCount = (m === "present" ? 1 : 0) + (a === "present" ? 1 : 0);
  const dayFraction = presentCount * 0.5; // 0, 0.5 ou 1 jour présent

  let status;
  if (m == null && a == null) status = "absent";
  else if (presentCount === 2) status = "present";
  else if (presentCount === 1) status = "partial";
  else status = "leave"; // les deux demi-journées ont un motif d'absence

  return { morning: m, afternoon: a, dayFraction, status };
}

// --- Alerte repos minimum entre deux jours ------------------

/** restViolation si repos entre départ(J-1) et arrivée(J) < seuil. */
export function checkRest(prevDeparture, currArrival, settings) {
  const dep = toMs(prevDeparture);
  const arr = toMs(currArrival);
  if (dep == null || arr == null) return { restMinutes: null, violation: false };
  const restMinutes = Math.round((arr - dep) / 60000);
  return {
    restMinutes,
    violation: restMinutes < (settings.restMinMinutes ?? 660),
  };
}

// --- Agrégation hebdomadaire : comp / supp ------------------

/**
 * @param {number} weeklyWorkedMinutes  somme des workedMinutes de la semaine
 * @param {Object} emp { contractType, weeklyContractMinutes }
 * @param {Object} settings { weeklyOvertimeAlertMinutes }
 */
export function classifyWeek(weeklyWorkedMinutes, emp, settings) {
  const contract = emp.weeklyContractMinutes ?? 0;
  const excess = weeklyWorkedMinutes - contract;
  let overtimeType = "none";
  let overtimeMinutes = 0;
  if (excess > 0) {
    overtimeMinutes = excess;
    overtimeType = emp.contractType === "part" ? "complementary" : "supplementary";
  }
  const alert =
    overtimeMinutes >= (settings.weeklyOvertimeAlertMinutes ?? 240);
  return {
    weeklyWorkedMinutes,
    contractMinutes: contract,
    excessMinutes: Math.max(0, excess),
    deficitMinutes: Math.max(0, -excess),
    overtimeType, // "none" | "complementary" | "supplementary"
    overtimeMinutes,
    overtimeAlert: alert,
  };
}

// --- Constantes convention ----------------------------------
// 36h75 (centièmes de la convention) = 36h + 0,75*60 = 36h45 réelles = 2205 min.
export const FULL_TIME_WEEKLY_MINUTES = 2205;

// Réglages par défaut
export const DEFAULT_SETTINGS = {
  restMinMinutes: 660, // 11h
  lateToleranceMinutes: 5,
  weeklyOvertimeAlertMinutes: 240, // 4h/semaine
  maxSpanMinutes: 720, // amplitude max 12h
  fullTimeWeeklyMinutes: FULL_TIME_WEEKLY_MINUTES,
  breakPaid: true, // pause badgée comptée dans les heures (présence, pause comprise)
  timezone: "Europe/Paris",
};

/**
 * Heures comptées d'une journée enregistrée (contrat, heures sup., planning, totaux).
 * Pause payée (défaut) : présence = départ − arrivée, pause comprise.
 * Sinon : travaillé = présence − pause badgée.
 */
export function countedMinutes(d, settings = {}) {
  if (!d) return 0;
  if (settings?.breakPaid === false) return d.workedMinutes || 0;
  if (typeof d.spanMinutes === "number") return d.spanMinutes;
  return (d.workedMinutes || 0) + (d.breakMinutes || 0);
}
