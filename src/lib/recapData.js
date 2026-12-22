// ============================================================
// recapData.js — Lecture des données d'un mois et construction du récap d'un salarié.
// Partagé par le Récap et la fenêtre Corriger : mêmes données, donc mêmes pauses estimées.
// ============================================================
import { getDaysRangeHealed, getLeaves } from "./store";
import { getLedgerRows, recomputePlanDay } from "./planStore";
import { hasInvalidBreakTimes } from "./timeLogic";
import { buildMonthlyRecap, monthBounds } from "./recap";

/** Retourne { weeks, totals, cadre?, stale } ; stale = nombre de jours non recalculés. */
export async function loadMonthlyRecap(emp, settings, year, month) {
  const { start, end } = monthBounds(year, month);
  // Recalcule d'abord les jours restés en suspens (coupure réseau…).
  const { days, stale } = await getDaysRangeHealed(emp, start, end);
  const leaves = await getLeaves(emp.id, start, end);
  let ledger = [];
  const readLedger = async () => (await getLedgerRows(emp.id)).filter((l) => l.date >= start && l.date <= end);
  try {
    ledger = await readLedger();
    // Lignes calculées par une ancienne version, recalculées une fois : heures de pause incohérentes (23h45) ou
    // pause encore calculée sur le planning (pas de plannedBreakMinutes, ex. tablette pas encore rechargée).
    const outdated = days.filter((d) => ledger.some((l) => l.date === d.date && ((l.hasPlanning && l.plannedBreakMinutes == null)
      || (hasInvalidBreakTimes(d) && (l.computedAt || 0) < (d.updatedAt || 0)))));
    for (let i = 0; i < outdated.length; i += 4) {
      await Promise.all(outdated.slice(i, i + 4).map((d) => recomputePlanDay(emp.id, d.date, { reason: "mise à jour du calcul" })));
    }
    if (outdated.length) ledger = await readLedger();
  } catch (_) { /* pauses indisponibles : heures quand même */ }
  return { ...buildMonthlyRecap(emp, settings, days, leaves, year, month, ledger), stale };
}
