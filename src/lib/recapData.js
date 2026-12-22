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
    // Heures de pause incohérentes : le compteur peut encore contenir l'ancienne durée (23h45). On le recalcule une fois.
    const outdated = days.filter((d) => hasInvalidBreakTimes(d) && ledger.some((l) => l.date === d.date && (l.computedAt || 0) < (d.updatedAt || 0)));
    for (const d of outdated) await recomputePlanDay(emp.id, d.date, { reason: "heures de pause incohérentes" });
    if (outdated.length) ledger = await readLedger();
  } catch (_) { /* pauses indisponibles : heures quand même */ }
  return { ...buildMonthlyRecap(emp, settings, days, leaves, year, month, ledger), stale };
}
