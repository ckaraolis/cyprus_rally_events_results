import { entryMixNovice } from "./dual-series";
import {
  competitiveStageNumber,
  isCompetitiveStage,
  isPreEventStage,
  stageLegNumber,
} from "./stage-kind";
import {
  parseStageTimingBlobEntry,
  type StageTimingBlobEntry,
} from "./shakedown-passes";
import type { Entry, SpeedBestMode, Stage } from "./types";

export type { SpeedBestMode };

export function stageChipLabel(stage: Stage, allStages: Stage[]): string {
  if (stage.kind === "shakedown") return "Shakedown";
  if (stage.kind === "qualify") return "Qualify";
  const n = competitiveStageNumber(stage, allStages);
  return n != null ? `SS${n}` : `SS${stage.order}`;
}

/** Strip a leading "SS1" / "SS 1" from a stage name so titles don't double the number. */
export function stageNameWithoutSsPrefix(name: string): string {
  return name.trim().replace(/^SS\s*\d+\s*[-–:]?\s*/i, "").trim();
}

export function stageHeadingLabel(stage: Stage, allStages: Stage[]): string {
  if (isPreEventStage(stage)) return stage.name || stageChipLabel(stage, allStages);
  const n = competitiveStageNumber(stage, allStages);
  const ss = n != null ? `SS${n}` : `SS${stage.order}`;
  const name = stageNameWithoutSsPrefix(stage.name ?? "");
  return name ? `${ss} ${name}` : ss;
}

export function parseClockToDayMs(value: string): number | null {
  const raw = value.trim();
  if (!raw) return null;
  const m = raw.match(
    /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:(?:[.,:])(\d{1,3}))?)?$/,
  );
  if (!m) return null;
  const h = Number.parseInt(m[1] ?? "0", 10);
  const min = Number.parseInt(m[2] ?? "0", 10);
  const sec = Number.parseInt(m[3] ?? "0", 10);
  const fracRaw = m[4] ?? "";
  const ms =
    fracRaw.length === 0
      ? 0
      : Number.parseInt(fracRaw.padEnd(3, "0").slice(0, 3), 10);
  return ((h * 60 + min) * 60 + sec) * 1000 + ms;
}

export function parseRallyStageTimingBlob(raw: string): Record<string, StageTimingBlobEntry> {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("{")) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, StageTimingBlobEntry> = {};
    for (const [stageId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      out[stageId] = parseStageTimingBlobEntry(value as Record<string, unknown>);
    }
    return out;
  } catch {
    return {};
  }
}

export const RALLY_EVENT_PENALTY_KEY = "__event_penalty__";
export const RALLY_EVENT_PENALTY_LIST_KEY = "__event_penalties__";
/** Per-entry map of leg → RET for End of LEG control (LEG sheets only). */
export const RALLY_LEG_END_KEY = "__leg_end__";

export type RallyLegEndOutcome = "RET";

function parseRallyLegEndMap(
  raw: string | undefined,
): Record<string, RallyLegEndOutcome> {
  const t = (raw ?? "").trim();
  if (!t.startsWith("{")) return {};
  try {
    const parsed = JSON.parse(t) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    const out: Record<string, RallyLegEndOutcome> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (v === "RET") out[k] = "RET";
    }
    return out;
  } catch {
    return {};
  }
}

/** RET marked on End of LEG control for this itinerary leg (null if clear). */
export function getRallyLegEndOutcome(
  row: Pick<Entry, "trialStartTime">,
  leg: number,
): RallyLegEndOutcome | null {
  const n = Number.isFinite(leg) && leg >= 1 ? Math.floor(leg) : 1;
  const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
  const map = parseRallyLegEndMap(blob[RALLY_LEG_END_KEY]?.penalty);
  return map[String(n)] === "RET" ? "RET" : null;
}

/**
 * Set or clear End of LEG RET for one leg. Returns updated trialStartTime JSON.
 * Does not touch stage times, After-SS, or Final.
 */
export function setRallyLegEndOutcomeOnBlob(
  trialStartTime: string,
  leg: number,
  outcome: RallyLegEndOutcome | null,
): string {
  const n = Number.isFinite(leg) && leg >= 1 ? Math.floor(leg) : 1;
  const blob = parseRallyStageTimingBlob(trialStartTime ?? "");
  const map = parseRallyLegEndMap(blob[RALLY_LEG_END_KEY]?.penalty);
  if (outcome === "RET") {
    map[String(n)] = "RET";
  } else {
    delete map[String(n)];
  }
  if (Object.keys(map).length === 0) {
    delete blob[RALLY_LEG_END_KEY];
  } else {
    blob[RALLY_LEG_END_KEY] = {
      startTime: "",
      finishTime: "",
      penalty: JSON.stringify(map),
      penaltyNote: "",
    };
  }
  return JSON.stringify(blob);
}

export type RallyEventPenaltyItem = {
  id: string;
  penalty: string;
  note: string;
  /** Applies from After SSx (and later / Final) onward. */
  afterStageOrder: number;
};

/** Parse admin penalty strings like `00:10` / `0:10` (mm:ss) into milliseconds. */
export function parsePenaltyDurationMs(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const m = t.match(/^(\d{1,3}):([0-5]?\d)$/);
  if (m) {
    const minutes = Number.parseInt(m[1] ?? "0", 10);
    const seconds = Number.parseInt(m[2] ?? "0", 10);
    if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return null;
    return (minutes * 60 + seconds) * 1000;
  }
  const secOnly = Number.parseInt(t, 10);
  if (Number.isFinite(secOnly) && secOnly >= 0) return secOnly * 1000;
  return null;
}

export function getRallyStageTimingValues(
  row: Entry,
  stageId: string,
): {
  startValue: string;
  finishValue: string;
  penaltyValue: string;
  penaltyNoteValue: string;
  rally2: boolean;
} {
  const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
  const values = blob[stageId] ?? {};
  return {
    startValue: values.startTime?.trim() ?? "",
    finishValue: values.finishTime?.trim() ?? "",
    penaltyValue: values.penalty?.trim() ?? "",
    penaltyNoteValue: values.penaltyNote?.trim() ?? "",
    rally2: values.rally2 === true,
  };
}

export const RALLY2_FOOTNOTE = "* Cars under Rally2 rules.";

/** LEG 2 starting-order print: cars that used Rally2 on LEG 1. */
export const RALLY2_LEG2_START_FOOTNOTE =
  "*Subject to passing rescrutineering for all retired car(s) restarting under Art.55.";

/** Rally2 marker applies only on competitive LEG 1 stages. */
export function stageAllowsRally2(
  stage: Pick<Stage, "leg" | "kind">,
): boolean {
  const leg =
    typeof stage.leg === "number" && Number.isFinite(stage.leg)
      ? Math.floor(stage.leg)
      : 1;
  return isCompetitiveStage(stage) && leg === 1;
}

/** True if the crew is marked Rally2 on any LEG1 stage in the set. */
export function entryHasRally2OnStages(
  row: Entry,
  stages: Array<Pick<Stage, "id" | "leg" | "kind">>,
): boolean {
  return stages.some(
    (st) =>
      stageAllowsRally2(st) &&
      getRallyStageTimingValues(row, st.id).rally2 === true,
  );
}

/** Fixed addition applied on top of the reference class-best stage time. */
export const RALLY2_NOTIONAL_ADDITION_MS = 10 * 60 * 1000;

export type Rally2ClassBestRef = {
  className: string;
  entryId: string;
  startNumber: number;
  driver: string;
  durationMs: number;
  notionalMs: number;
};

function normalizeEntryClass(value: string | undefined | null): string {
  return (value ?? "").trim();
}

/**
 * Encode a notional stage duration as start/finish clocks
 * (`00:00:00` + duration) so existing duration math still works.
 */
export function durationMsToNotionalClocks(
  durationMs: number,
  fractionDigits: 2 | 3 = 2,
): { startTime: string; finishTime: string } {
  const msSafe = Math.max(0, Math.floor(durationMs));
  const h = Math.floor(msSafe / 3_600_000);
  const m = Math.floor((msSafe % 3_600_000) / 60_000);
  const s = Math.floor((msSafe % 60_000) / 1000);
  const frac =
    fractionDigits === 3
      ? Math.floor(msSafe % 1000)
      : Math.floor((msSafe % 1000) / 10);
  const fracStr = String(frac).padStart(fractionDigits, "0");
  const zeroFrac = "0".repeat(fractionDigits);
  // Cap at 23h for clock parser; Rally2 stage times stay well below this.
  const hh = Math.min(23, h);
  return {
    startTime: `00:00:00.${zeroFrac}`,
    finishTime: `${String(hh).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${fracStr}`,
  };
}

/**
 * Fastest clocked (non-Rally2) stage time per class on a stage,
 * excluding the retiring car. Used for Rally2 notional times.
 */
export function listRally2ClassBestRefs(
  entries: Entry[],
  stage: Pick<Stage, "id" | "leg" | "kind" | "progressStatus">,
  excludeEntryId: string,
): Rally2ClassBestRef[] {
  const bestByClass = new Map<string, Rally2ClassBestRef>();
  for (const row of entries) {
    if (row.id === excludeEntryId) continue;
    if (row.start === false) continue;
    const className = normalizeEntryClass(row.class);
    if (!className) continue;
    const cell = resolveRallyStageCell(row, stage);
    if (cell.rally2) continue;
    if (cell.outcome != null || cell.durationMs == null) continue;
    const prev = bestByClass.get(className);
    if (prev && prev.durationMs <= cell.durationMs) continue;
    bestByClass.set(className, {
      className,
      entryId: row.id,
      startNumber: row.startNumber,
      driver: row.driver ?? "",
      durationMs: cell.durationMs,
      notionalMs: cell.durationMs + RALLY2_NOTIONAL_ADDITION_MS,
    });
  }
  return [...bestByClass.values()].sort((a, b) =>
    a.className.localeCompare(b.className, undefined, { sensitivity: "base" }),
  );
}

export function findRally2ClassBestRef(
  refs: Rally2ClassBestRef[],
  className: string,
): Rally2ClassBestRef | null {
  const want = normalizeEntryClass(className);
  if (!want) return null;
  return (
    refs.find(
      (r) => r.className.localeCompare(want, undefined, { sensitivity: "base" }) === 0,
    ) ?? null
  );
}

export type ResolvedRallyStageCell = {
  outcome: "DNS" | "DNF" | "RET" | null;
  durationMs: number | null;
  rally2: boolean;
};

export function isStageCancelled(
  stage: Pick<Stage, "progressStatus">,
): boolean {
  return stage.progressStatus === "cancelled";
}

export function isStageStopped(stage: Pick<Stage, "progressStatus">): boolean {
  return stage.progressStatus === "stopped";
}

/**
 * Cancelled stages contribute no times to overall / final classification.
 * After a cancelled SS, ranking matches the previous stage’s overall.
 */
export function stagesCountingInOverall(
  stages: Stage[],
): Stage[] {
  return stages.filter((st) => !isStageCancelled(st));
}

/** Terminal statuses that close a stage for LEG “all done” checks. */
export function isStageSettledForLeg(
  stage: Pick<Stage, "progressStatus">,
): boolean {
  const s = stage.progressStatus;
  return s === "completed" || s === "cancelled" || s === "stopped";
}

/** Stage cell from clocked times; Rally2 flag marks notional / restart times. */
export function resolveRallyStageCell(
  row: Entry,
  stage: Pick<Stage, "id" | "leg" | "kind" | "progressStatus">,
): ResolvedRallyStageCell {
  if (isStageCancelled(stage)) {
    return { outcome: null, durationMs: null, rally2: false };
  }
  const values = getRallyStageTimingValues(row, stage.id);
  const cell = classifyRallyStageLegCell(values.startValue, values.finishValue);
  return {
    outcome: cell.outcome,
    durationMs: cell.durationMs,
    rally2: stageAllowsRally2(stage) && values.rally2,
  };
}

export function parseEventPenaltyAfterOrder(raw: unknown, fallback = 1): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

export function getRallyEventPenaltyItems(row: Entry): RallyEventPenaltyItem[] {
  const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
  const listRaw = blob[RALLY_EVENT_PENALTY_LIST_KEY]?.penalty?.trim() ?? "";
  if (listRaw.startsWith("[")) {
    try {
      const parsed = JSON.parse(listRaw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .map((item, idx) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) return null;
            const rec = item as Record<string, unknown>;
            const penalty = typeof rec.penalty === "string" ? rec.penalty.trim() : "";
            if (!penalty) return null;
            return {
              id:
                typeof rec.id === "string" && rec.id
                  ? rec.id
                  : `${row.id}-ev-${idx}`,
              penalty,
              note: typeof rec.note === "string" ? rec.note : "",
              afterStageOrder: parseEventPenaltyAfterOrder(rec.afterStageOrder, 1),
            };
          })
          .filter((x): x is RallyEventPenaltyItem => x != null);
      }
    } catch {
      /* legacy below */
    }
  }
  const legacy = blob[RALLY_EVENT_PENALTY_KEY] ?? {};
  const legacyPenalty = legacy.penalty?.trim() ?? "";
  if (!legacyPenalty) return [];
  return [
    {
      id: `${row.id}-event-legacy`,
      penalty: legacyPenalty,
      note: legacy.penaltyNote?.trim() ?? "",
      afterStageOrder: 1,
    },
  ];
}

/** Event penalties that apply at/after a given stage order (After SSx / Final). */
export function getRallyEventPenaltyItemsThroughOrder(
  row: Entry,
  throughStageOrder: number,
): RallyEventPenaltyItem[] {
  return getRallyEventPenaltyItems(row).filter(
    (item) => item.afterStageOrder <= throughStageOrder,
  );
}

export function getRallyEventPenaltyTotalMs(
  row: Entry,
  throughStageOrder?: number,
): number {
  const items =
    throughStageOrder == null
      ? getRallyEventPenaltyItems(row)
      : getRallyEventPenaltyItemsThroughOrder(row, throughStageOrder);
  return items.reduce(
    (sum, item) => sum + (parsePenaltyDurationMs(item.penalty) ?? 0),
    0,
  );
}

export type RallyFinalRankRow = {
  row: Entry;
  timeMs: number | null;
  penaltyMs: number;
  totalMs: number | null;
  /** 0 = classified, 1 = retired (RET/DNF). DNS is omitted from final. */
  tier: 0 | 1;
  statusLabel: string | null;
};

export type RallyOverallRankRow = {
  row: Entry;
  ssTimesMs: number | null;
  penaltyMs: number;
  totalMs: number | null;
  /** 0 = classified, 1 = retired (RET/DNF), 2 = did not start */
  tier: 0 | 1 | 2;
  statusLabel: string | null;
};

/**
 * Stages that count toward overall / After-SS / Final for a crew.
 * Mix/Novice: LEG 2+ always count; LEG 1 stages count only when a time/outcome was set.
 */
export function stagesCountingForEntryOverall(
  stages: Stage[],
  entry: Pick<Entry, "mixNovice" | "trialStartTime">,
): Stage[] {
  const active = stagesCountingInOverall(stages);
  if (!entryMixNovice(entry)) return active;
  return active.filter((st) => {
    if (stageLegNumber(st) >= 2) return true;
    const cell = resolveRallyStageCell(entry as Entry, st);
    return cell.outcome != null || cell.durationMs != null;
  });
}

/**
 * Overall classification after a set of stages (After SSx):
 * (0) crews timed on every stage, by total,
 * (1) RET / DNF only when that outcome is on the *last* stage (this After SSx),
 * (2) DNS only when that outcome is on the *last* stage.
 * A DNF on SS3 appears on After SS3 only — not on After SS4 / later.
 * Incomplete crews (no times and no outcome on this stage) are omitted.
 * Mix/Novice appear on After-SS when they have counting-stage times (LEG 1 times included).
 */
export function buildRallyOverallRanking(
  entries: Entry[],
  stages: Stage[],
  eventPenaltyMode: "through-max" | "in-stages-only" = "through-max",
): RallyOverallRankRow[] {
  // Skip cancelled stages so After SSx matches the previous overall when SSx is cancelled.
  const activeStages = stagesCountingInOverall(stages);
  if (activeStages.length === 0) return [];
  return entries
    .map((row) => {
      const countingStages = stagesCountingForEntryOverall(activeStages, row);
      if (countingStages.length === 0) {
        return {
          row,
          ssTimesMs: null,
          penaltyMs: 0,
          totalMs: null,
          tier: null as 0 | 1 | 2 | null,
          statusLabel: null,
        };
      }
      const stageOrders = new Set(countingStages.map((s) => s.order));
      const throughOrder = Math.max(...countingStages.map((s) => s.order));
      const stageCells = countingStages.map((st) => {
        const values = getRallyStageTimingValues(row, st.id);
        const cell = resolveRallyStageCell(row, st);
        const jumpMs = parsePenaltyDurationMs(values.penaltyValue) ?? 0;
        return { cell, jumpMs, ssMs: cell.durationMs };
      });
      // Retirement status still comes from the sheet's last stage (selected After SSx).
      const lastSheetStage = activeStages[activeStages.length - 1]!;
      const lastOutcome = resolveRallyStageCell(row, lastSheetStage).outcome;
      const allTimed =
        stageCells.every((c) => c.cell.outcome == null && c.ssMs != null);
      const ssTimesMs = allTimed
        ? stageCells.reduce((sum, c) => sum + (c.ssMs ?? 0), 0)
        : null;
      const jumpPenaltyMs = stageCells.reduce((sum, c) => sum + c.jumpMs, 0);
      const eventPenaltyMs =
        eventPenaltyMode === "in-stages-only"
          ? getRallyEventPenaltyItems(row)
              .filter((item) => stageOrders.has(item.afterStageOrder))
              .reduce(
                (sum, item) =>
                  sum + (parsePenaltyDurationMs(item.penalty) ?? 0),
                0,
              )
          : throughOrder > 0
            ? getRallyEventPenaltyTotalMs(row, throughOrder)
            : 0;
      const penaltyMs = jumpPenaltyMs + eventPenaltyMs;
      const totalMs =
        ssTimesMs != null ? ssTimesMs + penaltyMs : null;

      let tier: 0 | 1 | 2 | null = null;
      let statusLabel: string | null = null;
      if (totalMs != null) {
        tier = 0;
      } else if (lastOutcome === "RET" || lastOutcome === "DNF") {
        // Only list retirements on the After SS sheet for the stage they went out.
        tier = 1;
        statusLabel = lastOutcome;
      } else if (lastOutcome === "DNS") {
        tier = 2;
        statusLabel = "DNS";
      }

      return { row, ssTimesMs, penaltyMs, totalMs, tier, statusLabel };
    })
    .filter((x): x is RallyOverallRankRow => x.tier != null)
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.tier === 0 && b.tier === 0) {
        const at = a.totalMs ?? 0;
        const bt = b.totalMs ?? 0;
        return at !== bt
          ? at - bt
          : a.row.startNumber - b.row.startNumber;
      }
      if (a.tier === 1 && b.tier === 1) {
        const ao = a.statusLabel === "RET" ? 0 : 1;
        const bo = b.statusLabel === "RET" ? 0 : 1;
        if (ao !== bo) return ao - bo;
      }
      return a.row.startNumber - b.row.startNumber;
    });
}

/**
 * Official Final Results order:
 * (0) classified finishers by total time,
 * (1) retirements (RET then DNF).
 * DNS / Start=No crews are omitted (not listed on the final sheet).
 * End of LEG RET (any leg in this stage set) lists the crew as RET here too.
 *
 * `eventPenaltyMode`:
 * - `through-max` (default): event penalties with afterStageOrder ≤ max stage order
 * - `in-stages-only`: only penalties whose afterStageOrder is in this stage set
 *   (use for Cyprus Challenge / per-leg “separate rally” sheets)
 */
export function buildRallyFinalRanking(
  entries: Entry[],
  stages: Stage[],
  eventPenaltyMode: "through-max" | "in-stages-only" = "through-max",
): RallyFinalRankRow[] {
  const activeStages = stagesCountingInOverall(stages);
  if (activeStages.length === 0) return [];
  const legsInFinal = new Set(activeStages.map((st) => stageLegNumber(st)));

  const ranked: RallyFinalRankRow[] = [];
  for (const row of entries) {
    const countingStages = stagesCountingForEntryOverall(activeStages, row);
    if (countingStages.length === 0) continue;
    const stageOrders = new Set(countingStages.map((s) => s.order));
    const throughOrder = Math.max(...countingStages.map((s) => s.order));
    const stageCells = countingStages.map((st) => {
      const values = getRallyStageTimingValues(row, st.id);
      const cell = resolveRallyStageCell(row, st);
      const jumpMs = parsePenaltyDurationMs(values.penaltyValue) ?? 0;
      const timeMs =
        cell.durationMs != null ? cell.durationMs + jumpMs : null;
      return { cell, timeMs };
    });
    const allTimed = stageCells.every(
      (c) => c.cell.outcome == null && c.timeMs != null,
    );
    const timeMs = allTimed
      ? stageCells.reduce((sum, c) => sum + (c.timeMs ?? 0), 0)
      : null;
    const penaltyMs =
      eventPenaltyMode === "in-stages-only"
        ? getRallyEventPenaltyItems(row)
            .filter((item) => stageOrders.has(item.afterStageOrder))
            .reduce(
              (sum, item) =>
                sum + (parsePenaltyDurationMs(item.penalty) ?? 0),
              0,
            )
        : getRallyEventPenaltyTotalMs(row, throughOrder);
    const totalMs = timeMs != null ? timeMs + penaltyMs : null;
    const rowOutcome = worstLegRowOutcome(stageCells.map((c) => c.cell));
    const nonStarter = row.start === false;
    const legEndRet = [...legsInFinal].some(
      (leg) => getRallyLegEndOutcome(row, leg) === "RET",
    );

    let tier: 0 | 1 | null = null;
    let statusLabel: string | null = null;
    if (legEndRet) {
      // End of LEG RET: retired on Final even if all SS times are complete.
      tier = 1;
      statusLabel = "RET";
    } else if (totalMs != null) {
      tier = 0;
    } else if (nonStarter || rowOutcome === "DNS") {
      // Omit DNS from official final — listed on After-SS / stage sheets only.
      continue;
    } else if (rowOutcome === "RET" || rowOutcome === "DNF") {
      tier = 1;
      statusLabel = rowOutcome;
    } else {
      continue;
    }

    ranked.push({
      row,
      timeMs: legEndRet ? null : timeMs,
      penaltyMs,
      totalMs: legEndRet ? null : totalMs,
      tier,
      statusLabel,
    });
  }

  return ranked.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier === 0 && b.tier === 0) {
      const at = a.totalMs ?? 0;
      const bt = b.totalMs ?? 0;
      return at !== bt
        ? at - bt
        : a.row.startNumber - b.row.startNumber;
    }
    if (a.tier === 1 && b.tier === 1) {
      const ao = a.statusLabel === "RET" ? 0 : 1;
      const bo = b.statusLabel === "RET" ? 0 : 1;
      if (ao !== bo) return ao - bo;
    }
    return a.row.startNumber - b.row.startNumber;
  });
}

/** Per-stage cell for leg classification: outcome markers vs clocked stage time. */
export function classifyRallyStageLegCell(startRaw: string, finishRaw: string): {
  outcome: "DNS" | "DNF" | "RET" | null;
  durationMs: number | null;
} {
  const su = startRaw.trim().toUpperCase();
  const fu = finishRaw.trim().toUpperCase();
  if (su === "DNS" || fu === "DNS") return { outcome: "DNS", durationMs: null };
  if (su === "DNF" || fu === "DNF") return { outcome: "DNF", durationMs: null };
  if (su === "RET" || fu === "RET") return { outcome: "RET", durationMs: null };
  const startMs = parseClockToDayMs(startRaw);
  const finishMs = parseClockToDayMs(finishRaw);
  if (startMs == null || finishMs == null) return { outcome: null, durationMs: null };
  const d = finishMs - startMs;
  if (d < 0) return { outcome: null, durationMs: null };
  return { outcome: null, durationMs: d };
}

export function worstLegRowOutcome(
  stages: Array<{ outcome: "DNS" | "DNF" | "RET" | null }>,
): "DNS" | "DNF" | "RET" | null {
  let hasDns = false;
  let hasDnf = false;
  let hasRet = false;
  for (const s of stages) {
    if (s.outcome === "DNS") hasDns = true;
    else if (s.outcome === "DNF") hasDnf = true;
    else if (s.outcome === "RET") hasRet = true;
  }
  if (hasDns) return "DNS";
  if (hasDnf) return "DNF";
  if (hasRet) return "RET";
  return null;
}

export function legOutcomeSortKey(o: "DNS" | "DNF" | "RET"): number {
  if (o === "DNS") return 0;
  if (o === "DNF") return 1;
  return 2;
}

export type SpeedTimedRunId = "trial" | "run1" | "run2" | "run3";

export function getSpeedRunDurationMs(
  row: Entry,
  runId: SpeedTimedRunId,
): number | null {
  if (getSpeedRunOutcomeLabel(row, runId)) return null;
  const startMs = getSpeedRunStartMs(row, runId);
  const finishMs = getSpeedRunFinishMs(row, runId);
  if (startMs == null || finishMs == null) return null;
  const diff = finishMs - startMs;
  if (diff < 0) return null;
  return diff;
}

function speedRunStartRaw(row: Entry, runId: SpeedTimedRunId): string {
  if (runId === "trial") return row.trialStartTime ?? "";
  if (runId === "run1") return row.run1StartTime ?? "";
  if (runId === "run2") return row.run2StartTime ?? "";
  return row.run3StartTime ?? "";
}

function speedRunFinishRaw(row: Entry, runId: SpeedTimedRunId): string {
  if (runId === "trial") return row.trialFinishTime ?? "";
  if (runId === "run1") return row.run1FinishTime ?? "";
  if (runId === "run2") return row.run2FinishTime ?? "";
  return row.run3FinishTime ?? "";
}

export function getSpeedRunStartMs(
  row: Entry,
  runId: SpeedTimedRunId,
): number | null {
  return parseClockToDayMs(speedRunStartRaw(row, runId));
}

export function getSpeedRunFinishMs(
  row: Entry,
  runId: SpeedTimedRunId,
): number | null {
  return parseClockToDayMs(speedRunFinishRaw(row, runId));
}

export function getSpeedRunOutcomeLabel(
  row: Entry,
  runId: SpeedTimedRunId,
): "DNS" | "DNF" | null {
  const start = speedRunStartRaw(row, runId).trim().toUpperCase();
  const finish = speedRunFinishRaw(row, runId).trim().toUpperCase();
  if (start === "DNS" || finish === "DNS") return "DNS";
  if (start === "DNF" || finish === "DNF") return "DNF";
  return null;
}

export function normalizeSpeedBestMode(raw: unknown): SpeedBestMode {
  return raw === "best-2-of-3" ? "best-2-of-3" : "fastest-run";
}

/** UI / print labels for speed timing slots + Best column. Trial never counts. */
export function speedRunLabels(mode: SpeedBestMode = "fastest-run"): {
  trial: string;
  run1: string;
  run2: string;
  run3: string;
  best: string;
} {
  return {
    trial: "Trial",
    run1: "1st Run",
    run2: "2nd Run",
    run3: "3rd Run",
    best: mode === "best-2-of-3" ? "Best 2 of 3" : "Best Time",
  };
}

/**
 * Best Time for classification (Trial always excluded):
 * - `fastest-run`: faster of 1st / 2nd
 * - `best-2-of-3`: sum of the two fastest among 1st / 2nd / 3rd (needs ≥2 times)
 */
export function getSpeedBestFromRunsMs(
  row: Entry,
  mode: SpeedBestMode = "fastest-run",
): number | null {
  if (mode === "best-2-of-3") {
    const times = (["run1", "run2", "run3"] as const)
      .map((id) => getSpeedRunDurationMs(row, id))
      .filter((t): t is number => t != null)
      .sort((a, b) => a - b);
    if (times.length < 2) return null;
    return times[0]! + times[1]!;
  }
  const r1 = getSpeedRunDurationMs(row, "run1");
  const r2 = getSpeedRunDurationMs(row, "run2");
  if (r1 == null && r2 == null) return null;
  if (r1 == null) return r2;
  if (r2 == null) return r1;
  return Math.min(r1, r2);
}

export type SpeedFinalRankRow = {
  row: Entry;
  trial: number | null;
  run1: number | null;
  run2: number | null;
  run3: number | null;
  bestFromRuns: number | null;
  /** Final Best/Total shown in the table. */
  bestDisplay: number | null;
  tier: 0 | 1 | 2 | 3;
  hasResult: boolean;
  nonStarter: boolean;
};

/**
 * Final order: (0) classified by Best Time, (1) started but no Best yet.
 * Non-starters (Start=No) are omitted from official final.
 * Scoring depends on `mode` (`fastest-run` vs `best-2-of-3`). Trial never counts.
 */
export function buildSpeedFinalRanking(
  rows: Entry[],
  mode: SpeedBestMode = "fastest-run",
): SpeedFinalRankRow[] {
  return rows
    .map((row) => {
      const nonStarter = row.start === false;
      const trial = getSpeedRunDurationMs(row, "trial");
      const run1 = getSpeedRunDurationMs(row, "run1");
      const run2 = getSpeedRunDurationMs(row, "run2");
      const run3 = getSpeedRunDurationMs(row, "run3");
      const hasResult =
        trial != null ||
        run1 != null ||
        run2 != null ||
        run3 != null ||
        getSpeedRunOutcomeLabel(row, "trial") != null ||
        getSpeedRunOutcomeLabel(row, "run1") != null ||
        getSpeedRunOutcomeLabel(row, "run2") != null ||
        getSpeedRunOutcomeLabel(row, "run3") != null;
      const bestFromRuns = getSpeedBestFromRunsMs(row, mode);
      let tier: 0 | 1 | 2 | 3;
      if (nonStarter) tier = 3;
      else if (bestFromRuns != null) tier = 0;
      else tier = 1;
      const bestDisplay =
        nonStarter ? null : bestFromRuns != null ? bestFromRuns : null;

      return {
        row,
        trial,
        run1,
        run2,
        run3,
        bestFromRuns,
        bestDisplay,
        tier,
        hasResult,
        nonStarter,
      };
    })
    .filter((x) => !x.nonStarter && x.hasResult)
    .sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      if (a.tier === 0 && b.tier === 0) {
        const d = (a.bestFromRuns ?? 0) - (b.bestFromRuns ?? 0);
        return d !== 0 ? d : a.row.startNumber - b.row.startNumber;
      }
      return a.row.startNumber - b.row.startNumber;
    });
}

/** Persist 3rd-run clocks in Event.algeTriggerCountByKey (no Prisma column). */
export type Run3TimesMap = Record<string, { start: string; finish: string }>;

export function normalizeRun3TimesMap(raw: unknown): Run3TimesMap {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Run3TimesMap = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    const entryId = id.trim();
    if (!entryId || !value || typeof value !== "object" || Array.isArray(value)) {
      continue;
    }
    const o = value as Record<string, unknown>;
    out[entryId] = {
      start: typeof o.start === "string" ? o.start : "",
      finish: typeof o.finish === "string" ? o.finish : "",
    };
  }
  return out;
}

export function buildRun3TimesMap(entries: Entry[]): Run3TimesMap {
  const out: Run3TimesMap = {};
  for (const e of entries) {
    const start = e.run3StartTime ?? "";
    const finish = e.run3FinishTime ?? "";
    if (!start && !finish) continue;
    out[e.id] = { start, finish };
  }
  return out;
}

export function applyRun3Times(
  entry: Entry,
  map: Run3TimesMap | undefined,
): Entry {
  const t = map?.[entry.id];
  return {
    ...entry,
    run3StartTime: t?.start ?? entry.run3StartTime ?? "",
    run3FinishTime: t?.finish ?? entry.run3FinishTime ?? "",
  };
}

/**
 * Format a stage/run duration.
 * `fractionDigits`: 2 = hundredths (0.01s), 3 = thousandths (0.001s).
 * Competitive SS use hundredths; Shakedown / Qualify use thousandths.
 */
export function formatDurationMs(
  ms: number | null,
  fractionDigits: 2 | 3 = 2,
): string {
  if (ms == null) return "—";
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  const s = Math.floor((ms % 60_000) / 1000);
  const frac =
    fractionDigits === 3
      ? Math.floor(ms % 1000)
      : Math.floor((ms % 1000) / 10);
  const fracStr = String(frac).padStart(fractionDigits, "0");
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${fracStr}`;
  }
  return `${m}:${String(s).padStart(2, "0")}.${fracStr}`;
}

export function formatStageDurationMs(
  ms: number | null,
  stage?: Pick<Stage, "kind"> | null,
): string {
  const digits: 2 | 3 =
    stage && isPreEventStage(stage) ? 3 : 2;
  return formatDurationMs(ms, digits);
}

export function formatDiffDurationMs(
  ms: number | null,
  fractionDigits: 2 | 3 = 2,
): string {
  const base = formatDurationMs(ms, fractionDigits);
  if (base.startsWith("0:")) return base.slice(2);
  return base;
}
