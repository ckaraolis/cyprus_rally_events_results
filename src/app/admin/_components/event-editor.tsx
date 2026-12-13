"use client";

import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import {
  deleteEvent,
  replaceEntries,
  replaceStages,
  saveRallyTimingControl,
  updateEventMeta,
} from "../actions";
import type {
  Entry,
  EventStatus,
  EventType,
  LegStartingOrder,
  RallyEvent,
  SpeedBestMode,
  SpeedRunImportStatus,
  Stage,
  StageProgressStatus,
} from "@/lib/rally/types";
import {
  emptyLegStartingOrder,
  QUALIFY_STARTING_ORDER_LEG,
  resolveStartingOrderTime,
  startingOrderScopeLabel,
} from "@/lib/rally/leg-starting-order";
import { printStartingOrderPdf } from "@/lib/rally/starting-order-print";
import { printOfficialFinalResultsPdf } from "@/lib/rally/official-final-print";
import {
  printRallyLegResultsPdf,
  printRallyStageResultsPdf,
  printSpeedFinalResultsPdf,
  printSpeedRunResultsPdf,
  type SpeedPrintRunId,
} from "@/lib/rally/results-print";
import {
  entryCyNational,
  entryMixNovice,
  entrySeries,
  filterEntriesCyNational,
  filterEntriesForLegVisibility,
  normalizeCyNational,
  normalizeMixNovice,
  normalizeRallySeries,
  usesDualSeriesEvent,
} from "@/lib/rally/dual-series";
import {
  createPreEventStage,
  isCompetitiveStage,
  isPreEventStage,
  reindexStagesInKindOrder,
  sortStagesByKindThenOrder,
  stageControlLabel,
  stageHasKind,
  competitiveStages,
  competitiveStagesByLeg,
  competitiveStagesForLegResults,
  stageLegNumber,
} from "@/lib/rally/stage-kind";
import {
  findShakedownPassForTrigger,
  getShakedownPassCount,
  getShakedownPasses,
  isShakedownStage,
  normalizeShakedownPassCount,
  parseStageTimingBlobEntry,
  setShakedownPass,
  shakedownPassIndexes,
  type ShakedownPassCount,
  type ShakedownPassIndex,
  type StageTimingBlobEntry,
} from "@/lib/rally/shakedown-passes";
import { AdminCountrySelect } from "./admin-country-select";
import {
  durationMsToNotionalClocks,
  findRally2ClassBestRef,
  formatDurationMs,
  getRallyLegEndOutcome,
  listRally2ClassBestRefs,
  RALLY2_NOTIONAL_ADDITION_MS,
  setRallyLegEndOutcomeOnBlob,
  speedRunLabels,
  stageAllowsRally2,
  type Rally2ClassBestRef,
} from "@/lib/rally/results-timing";
import {
  buildOfficialFinalResultRows,
  exportRallyAfterSsExcel,
  exportRallyFinalExcel,
  exportRallyLegExcel,
  exportRallyStageExcel,
  exportRallyStartingOrderExcel,
} from "@/lib/rally/admin-excel-export";
import { downloadExcelTable } from "@/lib/rally/download-excel";
import { normalizeCountryCode } from "@/lib/flags";

type Props = { event: RallyEvent };
type AdminTab =
  | "details"
  | "stages"
  | "entries"
  | "starting-order"
  | "timing"
  | "penalties"
  | "notice-board"
  | "official-final"
  | "cyprus-championship";
type SpeedTimingRun = "trial" | "run1" | "run2" | "run3";
type SpeedTimingOutcome = "ret" | "dnf" | null;
type AssignStartTimeRule = {
  id: string;
  fromCar: string;
  toCar: string;
  firstTime: string;
  intervalMin: string;
};
type RallyStageTimingBlob = Record<string, StageTimingBlobEntry>;
const RALLY_PENALTY_KEY = "__event_penalty__";
/** Multiple event-level penalties (admin Penalties tab); JSON array in `.penalty`. */
const RALLY_PENALTY_LIST_KEY = "__event_penalties__";

const LEG_END_TIMING_PREFIX = "__leg_end_control_";

function legEndTimingId(leg: number): string {
  return `${LEG_END_TIMING_PREFIX}${leg}`;
}

function parseLegEndTimingId(id: string): number | null {
  if (!id.startsWith(LEG_END_TIMING_PREFIX)) return null;
  const n = Number.parseInt(id.slice(LEG_END_TIMING_PREFIX.length), 10);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : null;
}

type TimingPickerItem =
  | { type: "stage"; stage: Stage }
  | { type: "legEnd"; leg: number };

/** Stage buttons plus End of LEG after the last competitive SS of each leg. */
function buildTimingPickerItems(stages: Stage[]): TimingPickerItem[] {
  const items: TimingPickerItem[] = [];
  for (let i = 0; i < stages.length; i++) {
    const s = stages[i]!;
    items.push({ type: "stage", stage: s });
    if (!isCompetitiveStage(s)) continue;
    const leg = stageLegNumber(s);
    const next = stages[i + 1];
    const nextSameLeg =
      next != null &&
      isCompetitiveStage(next) &&
      stageLegNumber(next) === leg;
    if (!nextSameLeg) items.push({ type: "legEnd", leg });
  }
  return items;
}

type EventPenaltyItem = {
  id: string;
  penalty: string;
  note: string;
  /** Stage order: penalty applies from "After SSx" (and Final) onward. */
  afterStageOrder: number;
};
type EventPenaltyLine = {
  id: string;
  carNumber: string;
  penalty: string;
  note: string;
  afterStageOrder: number;
};

function newPenaltyLineId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `pen-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

function parseAfterStageOrder(raw: unknown, fallback = 1): number {
  const n =
    typeof raw === "number"
      ? raw
      : typeof raw === "string"
        ? Number.parseInt(raw, 10)
        : Number.NaN;
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.floor(n);
}

function parseEventPenaltyItemsFromBlob(
  blob: RallyStageTimingBlob,
): EventPenaltyItem[] {
  const listRaw = blob[RALLY_PENALTY_LIST_KEY]?.penalty?.trim() ?? "";
  if (listRaw.startsWith("[")) {
    try {
      const parsed = JSON.parse(listRaw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .map((item) => {
            if (!item || typeof item !== "object" || Array.isArray(item)) return null;
            const row = item as Record<string, unknown>;
            const penalty = typeof row.penalty === "string" ? row.penalty.trim() : "";
            if (!penalty) return null;
            return {
              id:
                typeof row.id === "string" && row.id
                  ? row.id
                  : newPenaltyLineId(),
              penalty,
              note: typeof row.note === "string" ? row.note : "",
              afterStageOrder: parseAfterStageOrder(row.afterStageOrder, 1),
            };
          })
          .filter((x): x is EventPenaltyItem => x != null);
      }
    } catch {
      /* fall through to legacy */
    }
  }
  const legacy = blob[RALLY_PENALTY_KEY];
  const legacyPenalty = legacy?.penalty?.trim() ?? "";
  if (!legacyPenalty) return [];
  return [
    {
      id: newPenaltyLineId(),
      penalty: legacyPenalty,
      note: legacy?.penaltyNote?.trim() ?? "",
      afterStageOrder: 1,
    },
  ];
}

function loadEventPenaltyLinesFromEntries(entries: Entry[]): EventPenaltyLine[] {
  const lines: EventPenaltyLine[] = [];
  for (const row of entries) {
    const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
    for (const item of parseEventPenaltyItemsFromBlob(blob)) {
      lines.push({
        id: item.id,
        carNumber: String(row.startNumber),
        penalty: item.penalty,
        note: item.note,
        afterStageOrder: item.afterStageOrder,
      });
    }
  }
  return lines;
}

function writeEventPenaltyItemsToEntry(
  row: Entry,
  items: EventPenaltyItem[],
): Entry {
  const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
  delete blob[RALLY_PENALTY_KEY];
  if (items.length === 0) {
    delete blob[RALLY_PENALTY_LIST_KEY];
  } else {
    blob[RALLY_PENALTY_LIST_KEY] = {
      startTime: "",
      finishTime: "",
      penalty: JSON.stringify(items),
      penaltyNote: "",
    };
  }
  return {
    ...row,
    trialStartTime: Object.keys(blob).length > 0 ? JSON.stringify(blob) : "",
  };
}
const NOTICE_BOARD_DEFAULT_CATEGORIES = [
  "Supplementary Regulations",
  "Bulletins",
  "Steward Decisions",
  "Sportity",
  "Other",
] as const;
const MAX_INLINE_NOTICE_URL_LENGTH = 100_000;
const DEFAULT_RALLY_STAGE_ALGE_CONFIG: {
  startDeviceId: string;
  startChannelId: string;
  finishDeviceId: string;
  finishChannelId: string;
  gpsSectionId: string;
} = {
  startDeviceId: "",
  startChannelId: "0",
  finishDeviceId: "",
  finishChannelId: "1",
  gpsSectionId: "",
};

function normalizeInitialRallyStageAlgeConfig(
  raw: RallyEvent["rallyStageAlgeConfig"] | undefined,
): RallyEvent["rallyStageAlgeConfig"] {
  if (!raw) return {};
  const out: RallyEvent["rallyStageAlgeConfig"] = {};
  for (const [stageId, cfg] of Object.entries(raw)) {
    if (!cfg || typeof cfg !== "object") continue;
    const c = cfg as Record<string, unknown>;
    out[stageId] = {
      startDeviceId:
        typeof c.startDeviceId === "string" ? c.startDeviceId.trim() : "",
      startChannelId:
        typeof c.startChannelId === "string" ? c.startChannelId.trim() : "0",
      finishDeviceId:
        typeof c.finishDeviceId === "string" ? c.finishDeviceId.trim() : "",
      finishChannelId:
        typeof c.finishChannelId === "string" ? c.finishChannelId.trim() : "1",
      gpsSectionId:
        typeof c.gpsSectionId === "string" ? c.gpsSectionId.trim() : "",
    };
  }
  return out;
}

function timingSignature(meta: {
  speedRunImportStatus: {
    trial: SpeedRunImportStatus;
    run1: SpeedRunImportStatus;
    run2: SpeedRunImportStatus;
    run3: SpeedRunImportStatus;
  };
  rallyStageAlgeConfig?: RallyEvent["rallyStageAlgeConfig"];
}, entries: Entry[]): string {
  return JSON.stringify({
    speedRunImportStatus: meta.speedRunImportStatus,
    rallyStageAlgeConfig: meta.rallyStageAlgeConfig ?? {},
    times: entries.map((e) => ({
      id: e.id,
      trialStartTime: e.trialStartTime ?? "",
      trialFinishTime: e.trialFinishTime ?? "",
      run1StartTime: e.run1StartTime ?? "",
      run1FinishTime: e.run1FinishTime ?? "",
      run2StartTime: e.run2StartTime ?? "",
      run2FinishTime: e.run2FinishTime ?? "",
      run3StartTime: e.run3StartTime ?? "",
      run3FinishTime: e.run3FinishTime ?? "",
    })),
  });
}

function parseTimingOutcome(startValue: string, finishValue: string): SpeedTimingOutcome {
  const start = startValue.trim().toUpperCase();
  const finish = finishValue.trim().toUpperCase();
  if (start === "RET" || finish === "RET") return "ret";
  if (start === "DNF" || finish === "DNF") return "dnf";
  return null;
}

function formatTimingOutcomeLabel(outcome: SpeedTimingOutcome): string | null {
  if (outcome === "ret") return "Retired";
  if (outcome === "dnf") return "Do Not Finish";
  return null;
}

function normalizePenaltyInput(raw: string): string {
  return raw.replace(/[^0-9:]/g, "").slice(0, 6);
}

function speedRunIdLabel(
  run: SpeedTimingRun,
  mode: SpeedBestMode = "fastest-run",
): string {
  const labels = speedRunLabels(mode);
  if (run === "trial") return labels.trial;
  if (run === "run1") return labels.run1;
  if (run === "run2") return labels.run2;
  return labels.run3;
}

function parseRallyStageTimingBlob(raw: string): RallyStageTimingBlob {
  const trimmed = raw.trim();
  if (!trimmed || !trimmed.startsWith("{")) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: RallyStageTimingBlob = {};
    for (const [stageId, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      out[stageId] = parseStageTimingBlobEntry(value as Record<string, unknown>);
    }
    return out;
  } catch {
    return {};
  }
}

/** Ask Rally GPS which car is within radiusM of a stage start/finish. */
async function fetchNearestGpsCar(input: {
  gpsServerUrl: string;
  sectionId: string;
  point: "start" | "finish";
  radiusM?: number;
}): Promise<
  | { ok: true; carNumber: number; distanceM: number; pointLabel: string | null }
  | { ok: false; error: string }
> {
  const base = input.gpsServerUrl.trim().replace(/\/$/, "");
  if (!base) return { ok: false, error: "GPS server URL is empty" };
  const sectionId = input.sectionId.trim();
  if (!sectionId) return { ok: false, error: "GPS section ID is empty for this stage" };
  const radiusM = input.radiusM ?? 500;
  const url = new URL(`${base}/api/nearest-car`);
  url.searchParams.set("sectionId", sectionId);
  url.searchParams.set("point", input.point);
  url.searchParams.set("radiusM", String(radiusM));
  try {
    const res = await fetch(url.toString(), { cache: "no-store" });
    const data = (await res.json().catch(() => ({}))) as {
      car?: { carNumber?: string | number; distanceM?: number } | null;
      pointLabel?: string | null;
      error?: string;
    };
    if (!res.ok || !data.car?.carNumber) {
      const authHint =
        res.status === 401 || res.status === 403
          ? " (GPS nearest-car blocked — deploy GPS auth allowlist for /api/nearest-car)"
          : "";
      return {
        ok: false,
        error:
          (data.error ||
            `no GPS car within ${radiusM}m of ${data.pointLabel || input.point}`) +
          authHint,
      };
    }
    const carNumber =
      typeof data.car.carNumber === "number"
        ? Math.floor(data.car.carNumber)
        : Number.parseInt(String(data.car.carNumber), 10);
    if (Number.isNaN(carNumber)) {
      return { ok: false, error: "GPS returned an invalid car number" };
    }
    return {
      ok: true,
      carNumber,
      distanceM: Number(data.car.distanceM) || 0,
      pointLabel: data.pointLabel ?? null,
    };
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "GPS nearest-car request failed",
    };
  }
}

export function EventEditor({ event: initial }: Props) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [logoUploading, setLogoUploading] = useState(false);
  const [logoUploadError, setLogoUploadError] = useState<string | null>(null);
  const [docUploading, setDocUploading] = useState(false);
  const [docUploadError, setDocUploadError] = useState<string | null>(null);
  const [newDocTitle, setNewDocTitle] = useState("");
  const [newDocCategory, setNewDocCategory] = useState<string>(
    NOTICE_BOARD_DEFAULT_CATEGORIES[0],
  );
  const [newDocUrl, setNewDocUrl] = useState("");
  const [newDocPassword, setNewDocPassword] = useState("");
  const [editingNoticeDocId, setEditingNoticeDocId] = useState<string | null>(null);
  const [newCustomCategory, setNewCustomCategory] = useState("");
  const [meta, setMeta] = useState({
    name: initial.name,
    logoUrl: initial.logoUrl ?? "",
    type: initial.type ?? "rally",
    dateStart: initial.dateStart,
    dateEnd: initial.dateEnd ?? initial.dateStart,
    location: initial.location,
    status: initial.status,
    speedRunImportStatus: {
      trial: initial.speedRunImportStatus?.trial ?? "scheduled",
      run1: initial.speedRunImportStatus?.run1 ?? "scheduled",
      run2: initial.speedRunImportStatus?.run2 ?? "scheduled",
      run3: initial.speedRunImportStatus?.run3 ?? "scheduled",
    },
    algeTriggerCountByKey: initial.algeTriggerCountByKey ?? {},
    rallyStageAlgeConfig: normalizeInitialRallyStageAlgeConfig(
      initial.rallyStageAlgeConfig,
    ),
    officialNoticeCustomCategories: initial.officialNoticeCustomCategories ?? [],
    officialNoticeDocuments: initial.officialNoticeDocuments ?? [],
    legStartingOrders: initial.legStartingOrders ?? {},
    finalResultsPublished: initial.finalResultsPublished === true,
    speedBestMode: (initial.speedBestMode === "best-2-of-3"
      ? "best-2-of-3"
      : "fastest-run") as SpeedBestMode,
    gpsAlgeAutoBib: initial.gpsAlgeAutoBib === true,
    gpsServerUrl: (initial.gpsServerUrl ?? "").trim().replace(/\/$/, ""),
    clerkOfTheCourse: initial.clerkOfTheCourse ?? "",
    steward1: initial.steward1 ?? "",
    steward2: initial.steward2 ?? "",
    steward3: initial.steward3 ?? "",
  });
  const [stages, setStages] = useState<Stage[]>(() =>
    sortStagesByKindThenOrder(
      [...initial.stages].map((s) => ({
        ...s,
        kind:
          s.kind === "shakedown" || s.kind === "qualify" ? s.kind : "ss",
        ...(s.kind === "shakedown"
          ? {
              shakedownPassCount: normalizeShakedownPassCount(
                s.shakedownPassCount,
              ),
            }
          : {}),
        progressStatus: s.progressStatus ?? "pending",
        firstCarStartTime: s.firstCarStartTime ?? null,
        leg:
          typeof s.leg === "number" && Number.isFinite(s.leg) && Math.floor(s.leg) >= 0
            ? Math.floor(s.leg)
            : 1,
      })),
    ),
  );
  const [entries, setEntries] = useState<Entry[]>(() =>
    [...initial.entries].map((e) => ({
      ...e,
      entrance: e.entrance ?? "",
      start: e.start !== false,
      trialStartTime: e.trialStartTime ?? "",
      trialFinishTime: e.trialFinishTime ?? "",
      run1StartTime: e.run1StartTime ?? "",
      run1FinishTime: e.run1FinishTime ?? "",
      run2StartTime: e.run2StartTime ?? "",
      run2FinishTime: e.run2FinishTime ?? "",
      run3StartTime: e.run3StartTime ?? "",
      run3FinishTime: e.run3FinishTime ?? "",
      driverCountryCode: e.driverCountryCode ?? "",
      coDriverCountryCode: e.coDriverCountryCode ?? "",
      series: normalizeRallySeries(e.series),
      cyNational: normalizeCyNational(e.cyNational),
      mixNovice: normalizeMixNovice(e.mixNovice),
    })),
  );
  const dualSeriesEvent = usesDualSeriesEvent(meta.name);
  const cyprusChampionshipPreview = useMemo(() => {
    const columns = [
      "Pos",
      "#",
      "Driver",
      "Co-driver",
      "Car",
      "Class",
      "Time",
      "Penalty",
      "Total time",
      "Diff",
    ];
    const cyprusEntries = filterEntriesCyNational(
      entries.filter((e) => e.start !== false),
    );
    const legs = competitiveStagesByLeg(stages);
    if (cyprusEntries.length === 0) {
      return {
        columns,
        legs: [] as Array<{
          leg: number;
          stageLabels: string;
          rows: string[][];
        }>,
        emptyMessage: "No CY NATIONAL = Yes crews yet.",
      };
    }
    if (legs.length === 0) {
      return {
        columns,
        legs: [] as Array<{
          leg: number;
          stageLabels: string;
          rows: string[][];
        }>,
        emptyMessage: "Add competitive stages to build classification.",
      };
    }
    return {
      columns,
      legs: legs.map(({ leg, stages: stagesInLeg }) => ({
        leg,
        stageLabels: stagesInLeg
          .map((st) => stageControlLabel(st, stages).replace(/\s+/g, ""))
          .join("–"),
        rows: buildOfficialFinalResultRows(
          filterEntriesForLegVisibility(cyprusEntries, leg),
          stagesInLeg,
          "in-stages-only",
        ),
      })),
      emptyMessage: "",
    };
  }, [entries, stages]);
  const [penaltyLines, setPenaltyLines] = useState<EventPenaltyLine[]>(() =>
    loadEventPenaltyLinesFromEntries(initial.entries),
  );
  const [flash, setFlash] = useState<string | null>(null);
  const [algeStartDeviceId, setAlgeStartDeviceId] = useState("");
  const [algeStartChannelId, setAlgeStartChannelId] = useState("0");
  const [algeFinishDeviceId, setAlgeFinishDeviceId] = useState("");
  const [algeFinishChannelId, setAlgeFinishChannelId] = useState("1");
  const [algeWsEndpoint, setAlgeWsEndpoint] = useState(
    "https://www.alge-results.com/devices",
  );
  const [algeWsToken, setAlgeWsToken] = useState("");
  const [algeWsTopic, setAlgeWsTopic] = useState("");
  const [streamConnected, setStreamConnected] = useState(false);
  const [streamInfo, setStreamInfo] = useState<string>("Disconnected");
  const [streamLastPayload, setStreamLastPayload] = useState<string>("");
  const stompRef = useRef<{
    deactivate: () => Promise<void> | void;
  } | null>(null);
  const liveSaveInFlightRef = useRef(false);
  const liveSaveQueuedRef = useRef<Entry[] | null>(null);
  /** Serialize ALGE trigger applies so dual start/finish handlers cannot clobber each other. */
  const algeTriggerChainRef = useRef<Promise<void>>(Promise.resolve());
  const [activeTab, setActiveTab] = useState<AdminTab>("details");
  useEffect(() => {
    if (
      activeTab === "cyprus-championship" &&
      (!dualSeriesEvent || meta.type !== "rally")
    ) {
      setActiveTab("details");
    }
  }, [dualSeriesEvent, meta.type, activeTab]);
  const [startingOrderLeg, setStartingOrderLeg] = useState<number>(1);
  const [timingRun, setTimingRun] = useState<SpeedTimingRun>("trial");
  const timingRunRef = useRef<SpeedTimingRun>("trial");
  const [rallyTimingStageId, setRallyTimingStageId] = useState<string>("");
  const rallyTimingStageIdRef = useRef<string>("");
  const [showAssignStartModal, setShowAssignStartModal] = useState(false);
  const [assignStartRules, setAssignStartRules] = useState<AssignStartTimeRule[]>([
    {
      id: "rule-1",
      fromCar: "1",
      toCar: "1",
      firstTime: "10:00",
      intervalMin: "2",
    },
  ]);
  const [rally2Modal, setRally2Modal] = useState<{
    entryId: string;
    selectedClass: string;
  } | null>(null);
  const metaRef = useRef(meta);
  const entriesRef = useRef(entries);
  const stagesRef = useRef(stages);
  const timingAutosaveInFlightRef = useRef(false);
  const timingAutosaveQueuedRef = useRef(false);
  const timingAutosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Bumps on every local timing edit so in-flight autosaves cannot freeze a stale snapshot as “saved”. */
  const timingSaveGenRef = useRef(0);
  const lastTimingSavedSigRef = useRef(timingSignature(meta, entries));
  const [savedRallyStageAlgeSig, setSavedRallyStageAlgeSig] = useState<string>(() =>
    JSON.stringify(
      normalizeInitialRallyStageAlgeConfig(initial.rallyStageAlgeConfig),
    ),
  );
  const rallyStageAlgeConfigDirty =
    JSON.stringify(meta.rallyStageAlgeConfig) !== savedRallyStageAlgeSig;

  const eventId = initial.id;

  useEffect(() => {
    timingRunRef.current = timingRun;
  }, [timingRun]);

  useEffect(() => {
    rallyTimingStageIdRef.current = rallyTimingStageId;
  }, [rallyTimingStageId]);

  useEffect(() => {
    metaRef.current = meta;
  }, [meta]);

  useEffect(() => {
    entriesRef.current = entries;
  }, [entries]);

  useEffect(() => {
    stagesRef.current = stages;
  }, [stages]);

  const sortedStages = useMemo(
    () => sortStagesByKindThenOrder(stages),
    [stages],
  );

  /** 1-based SS index among competitive stages only (Shakedown/Qualify excluded). */
  const competitiveSsNumberById = useMemo(() => {
    const map = new Map<string, number>();
    competitiveStages(sortedStages).forEach((s, i) => map.set(s.id, i + 1));
    return map;
  }, [sortedStages]);

  /** Timing control only lists crews marked Start = Yes. */
  const timingEntries = useMemo(
    () =>
      entries
        .filter((e) => e.start !== false)
        .slice()
        .sort((a, b) => a.startNumber - b.startNumber),
    [entries],
  );

  const availableLegs = useMemo(() => {
    const set = new Set<number>();
    for (const s of stages) {
      if (!isCompetitiveStage(s)) continue;
      if (typeof s.leg === "number" && s.leg >= 1) set.add(Math.floor(s.leg));
    }
    const list = [...set].sort((a, b) => a - b);
    return list.length > 0 ? list : [1];
  }, [stages]);

  const hasShakedown = stageHasKind(stages, "shakedown");
  const hasQualify = stageHasKind(stages, "qualify");

  /** Starting Order scopes: Qualify (when enabled) then competitive LEGs. */
  const startingOrderScopes = useMemo(() => {
    const legs = availableLegs;
    return hasQualify ? [QUALIFY_STARTING_ORDER_LEG, ...legs] : legs;
  }, [availableLegs, hasQualify]);

  function setPreEventStageEnabled(
    kind: "shakedown" | "qualify",
    enabled: boolean,
  ) {
    setStages((prev) => {
      const without = prev.filter((s) => (s.kind ?? "ss") !== kind);
      if (!enabled) return reindexStagesInKindOrder(without);
      if (without.some((s) => (s.kind ?? "ss") === kind)) {
        return reindexStagesInKindOrder(without);
      }
      return reindexStagesInKindOrder([...without, createPreEventStage(kind)]);
    });
  }

  useEffect(() => {
    if (!startingOrderScopes.includes(startingOrderLeg)) {
      setStartingOrderLeg(startingOrderScopes[0] ?? 1);
    }
  }, [startingOrderScopes, startingOrderLeg]);

  const currentLegStartingOrder: LegStartingOrder = useMemo(() => {
    const key = String(startingOrderLeg);
    const existing = meta.legStartingOrders[key];
    if (existing) {
      return {
        ...emptyLegStartingOrder(startingOrderLeg),
        ...existing,
        startTimeByEntryId: existing.startTimeByEntryId ?? {},
      };
    }
    return emptyLegStartingOrder(startingOrderLeg);
  }, [meta.legStartingOrders, startingOrderLeg]);

  const startingOrderRows = useMemo(() => {
    const byId = new Map(entries.map((e) => [e.id, e]));
    return currentLegStartingOrder.entryIds
      .map((id) => byId.get(id))
      .filter((e): e is Entry => Boolean(e));
  }, [currentLegStartingOrder.entryIds, entries]);

  function patchCurrentLegStartingOrder(
    patch: Partial<LegStartingOrder> | ((prev: LegStartingOrder) => LegStartingOrder),
  ) {
    setMeta((m) => {
      const key = String(startingOrderLeg);
      const prev = {
        ...emptyLegStartingOrder(startingOrderLeg),
        ...(m.legStartingOrders[key] ?? {}),
        startTimeByEntryId: m.legStartingOrders[key]?.startTimeByEntryId ?? {},
      };
      const next =
        typeof patch === "function" ? patch(prev) : { ...prev, ...patch, leg: startingOrderLeg };
      return {
        ...m,
        legStartingOrders: {
          ...m.legStartingOrders,
          [key]: next,
        },
      };
    });
  }

  function loadStartingOrderFromEntries() {
    const starters = entries
      .filter((e) => e.start !== false)
      .slice()
      .sort((a, b) => a.startNumber - b.startNumber);
    if (starters.length === 0) {
      setFlash("No entries with Start = Yes. Mark crews as Start Yes in Entries first.");
      return;
    }
    const starterIds = new Set(starters.map((e) => e.id));
    const prevIds = currentLegStartingOrder.entryIds.filter((id) => starterIds.has(id));
    const prevSet = new Set(prevIds);
    const appended = starters.filter((e) => !prevSet.has(e.id)).map((e) => e.id);
    const entryIds = [...prevIds, ...appended];
    const idSet = new Set(entryIds);
    const startTimeByEntryId: Record<string, string> = {};
    for (const [id, clock] of Object.entries(
      currentLegStartingOrder.startTimeByEntryId ?? {},
    )) {
      if (idSet.has(id)) startTimeByEntryId[id] = clock;
    }
    patchCurrentLegStartingOrder({
      entryIds,
      firstCarStartTime: currentLegStartingOrder.firstCarStartTime || "09:00",
      intervalMinutes:
        currentLegStartingOrder.intervalMinutes >= 0
          ? currentLegStartingOrder.intervalMinutes
          : 1,
      startTimeByEntryId,
    });
    setFlash(
      `Loaded ${entryIds.length} starter(s) for ${startingOrderScopeLabel(startingOrderLeg)} (Start = Yes).`,
    );
  }

  function moveStartingOrderEntry(entryId: string, direction: -1 | 1) {
    patchCurrentLegStartingOrder((prev) => {
      const ids = [...prev.entryIds];
      const idx = ids.indexOf(entryId);
      if (idx < 0) return prev;
      const nextIdx = idx + direction;
      if (nextIdx < 0 || nextIdx >= ids.length) return prev;
      const tmp = ids[idx]!;
      ids[idx] = ids[nextIdx]!;
      ids[nextIdx] = tmp;
      return { ...prev, entryIds: ids };
    });
  }

  function setStartingOrderFirst(entryId: string) {
    patchCurrentLegStartingOrder((prev) => {
      if (!prev.entryIds.includes(entryId)) return prev;
      return {
        ...prev,
        entryIds: [entryId, ...prev.entryIds.filter((id) => id !== entryId)],
      };
    });
  }

  function removeFromStartingOrder(entryId: string) {
    patchCurrentLegStartingOrder((prev) => {
      const startTimeByEntryId = { ...(prev.startTimeByEntryId ?? {}) };
      delete startTimeByEntryId[entryId];
      return {
        ...prev,
        entryIds: prev.entryIds.filter((id) => id !== entryId),
        startTimeByEntryId,
      };
    });
  }

  function setManualStartingOrderTime(entryId: string, value: string) {
    patchCurrentLegStartingOrder((prev) => {
      const startTimeByEntryId = { ...(prev.startTimeByEntryId ?? {}) };
      const trimmed = value.trim();
      if (!trimmed) {
        delete startTimeByEntryId[entryId];
      } else {
        startTimeByEntryId[entryId] = trimmed;
      }
      return { ...prev, startTimeByEntryId };
    });
  }

  /** Re-apply first-car + interval to every row (clears manual time overrides). */
  function applyIntervalToAllStartTimes() {
    patchCurrentLegStartingOrder({ startTimeByEntryId: {} });
    setFlash(
      `Applied ${currentLegStartingOrder.intervalMinutes} min interval from ${currentLegStartingOrder.firstCarStartTime || "09:00"} to all cars.`,
    );
  }

  function saveStartingOrder() {
    setFlash(null);
    startTransition(async () => {
      const { payload, removedInlineDocs } = sanitizeMetaForSave(meta);
      const res = await updateEventMeta(eventId, payload);
      if (!res.ok) {
        setFlash(`Save failed: ${res.error}`);
        return;
      }
      if (removedInlineDocs > 0) setMeta(payload);
      setFlash(`Starting order for ${startingOrderScopeLabel(startingOrderLeg)} saved.`);
      router.refresh();
    });
  }

  function printCurrentStartingOrder() {
    if (startingOrderRows.length === 0) {
      setFlash("Load starters before printing the starting order.");
      return;
    }
    void printStartingOrderPdf({
      eventName: meta.name || "Event",
      leg: startingOrderLeg,
      logoUrl: meta.logoUrl ?? "",
      rows: startingOrderRows,
      firstCarStartTime: currentLegStartingOrder.firstCarStartTime || "09:00",
      intervalMinutes: currentLegStartingOrder.intervalMinutes,
      startTimeByEntryId: currentLegStartingOrder.startTimeByEntryId ?? {},
      stages,
      clerkOfTheCourse: meta.clerkOfTheCourse,
    });
  }

  function exportCurrentStartingOrderExcel() {
    if (startingOrderRows.length === 0) {
      setFlash("Load starters before exporting the starting order.");
      return;
    }
    void exportRallyStartingOrderExcel({
      eventName: meta.name || "Event",
      leg: startingOrderLeg,
      rows: startingOrderRows,
      firstCarStartTime: currentLegStartingOrder.firstCarStartTime || "09:00",
      intervalMinutes: currentLegStartingOrder.intervalMinutes,
      startTimeByEntryId: currentLegStartingOrder.startTimeByEntryId ?? {},
    });
  }

  useEffect(() => {
    if (meta.type !== "rally") return;
    if (sortedStages.length === 0) {
      setRallyTimingStageId("");
      return;
    }
    if (sortedStages.some((s) => s.id === rallyTimingStageId)) return;
    const legEnd = parseLegEndTimingId(rallyTimingStageId);
    if (legEnd != null) {
      const legs = new Set(
        competitiveStagesByLeg(sortedStages).map((g) => g.leg),
      );
      if (legs.has(legEnd)) return;
    }
    setRallyTimingStageId(sortedStages[0]?.id ?? "");
  }, [meta.type, rallyTimingStageId, sortedStages]);

  function getRallyStageAlgeConfig(stageId: string) {
    return (
      meta.rallyStageAlgeConfig[stageId] ?? {
        ...DEFAULT_RALLY_STAGE_ALGE_CONFIG,
      }
    );
  }

  function updateRallyStageAlgeConfig(
    stageId: string,
    patch: Partial<(typeof DEFAULT_RALLY_STAGE_ALGE_CONFIG)>,
  ) {
    setMeta((m) => ({
      ...m,
      rallyStageAlgeConfig: {
        ...m.rallyStageAlgeConfig,
        [stageId]: {
          ...(m.rallyStageAlgeConfig[stageId] ?? DEFAULT_RALLY_STAGE_ALGE_CONFIG),
          ...patch,
        },
      },
    }));
  }

  function sanitizeMetaForSave<
    T extends { officialNoticeDocuments: RallyEvent["officialNoticeDocuments"] },
  >(input: T): {
    payload: T;
    removedInlineDocs: number;
  } {
    let removedInlineDocs = 0;
    const officialNoticeDocuments = input.officialNoticeDocuments.filter((doc) => {
      const url = (doc.url ?? "").trim();
      const isOversizedDataUrl =
        url.startsWith("data:") && url.length > MAX_INLINE_NOTICE_URL_LENGTH;
      if (isOversizedDataUrl) removedInlineDocs += 1;
      return !isOversizedDataUrl;
    });
    if (removedInlineDocs === 0) return { payload: input, removedInlineDocs: 0 };
    return {
      payload: { ...input, officialNoticeDocuments },
      removedInlineDocs,
    };
  }

  function saveMeta() {
    setFlash(null);
    startTransition(async () => {
      const { payload, removedInlineDocs } = sanitizeMetaForSave(meta);
      const res = await updateEventMeta(eventId, payload);
      if (!res.ok) {
        setFlash(`Save failed: ${res.error}`);
        return;
      }
      if (removedInlineDocs > 0) {
        setMeta(payload);
        setFlash(
          `Event saved. Removed ${removedInlineDocs} oversized inline notice document(s) to avoid request-size errors.`,
        );
      } else {
        setFlash("Event details saved.");
      }
      setSavedRallyStageAlgeSig(JSON.stringify(payload.rallyStageAlgeConfig));
      router.refresh();
    });
  }

  function saveStages() {
    setFlash(null);
    const ordered = reindexStagesInKindOrder(stages);
    startTransition(async () => {
      await replaceStages(eventId, ordered);
      setStages(ordered);
      setFlash("Stages saved.");
      router.refresh();
    });
  }

  function saveEntries() {
    setFlash(null);
    startTransition(async () => {
      await replaceEntries(eventId, entries);
      setFlash("Entries saved.");
      router.refresh();
    });
  }

  function savePenalties() {
    setFlash(null);
    const byCar = new Map<number, EventPenaltyItem[]>();
    const unknownCars: string[] = [];
    const entryByCar = new Map(entries.map((e) => [e.startNumber, e]));
    const validOrders = new Set(
      competitiveStages(stages).map((s) => s.order),
    );
    for (const line of penaltyLines) {
      const carRaw = line.carNumber.trim();
      const penalty = normalizePenaltyInput(line.penalty).trim();
      if (!carRaw && !penalty && !line.note.trim()) continue;
      if (!carRaw || !penalty) {
        setFlash("Each penalty line needs a car number and penalty time (mm:ss).");
        return;
      }
      if (!validOrders.has(line.afterStageOrder)) {
        setFlash("Each penalty needs a valid After SS stage.");
        return;
      }
      const carNo = Number.parseInt(carRaw, 10);
      if (!Number.isFinite(carNo) || !entryByCar.has(carNo)) {
        unknownCars.push(carRaw);
        continue;
      }
      const list = byCar.get(carNo) ?? [];
      list.push({
        id: line.id || newPenaltyLineId(),
        penalty,
        note: line.note.trim(),
        afterStageOrder: line.afterStageOrder,
      });
      byCar.set(carNo, list);
    }
    if (unknownCars.length > 0) {
      setFlash(
        `Unknown car number(s): ${[...new Set(unknownCars)].join(", ")}. Add the crew in Entries first.`,
      );
      return;
    }
    const nextEntries = entries.map((row) =>
      writeEventPenaltyItemsToEntry(row, byCar.get(row.startNumber) ?? []),
    );
    setEntries(nextEntries);
    entriesRef.current = nextEntries;
    setPenaltyLines(loadEventPenaltyLinesFromEntries(nextEntries));
    startTransition(async () => {
      await replaceEntries(eventId, nextEntries);
      setFlash("Penalties saved.");
      router.refresh();
    });
  }

  function saveTiming() {
    setFlash(null);
    startTransition(async () => {
      const { payload, removedInlineDocs } = sanitizeMetaForSave(meta);
      const res = await saveRallyTimingControl(eventId, {
        meta: payload,
        entries,
        includeMeta: true,
      });
      if (!res.ok) {
        setFlash(`Timing save failed: ${res.error}`);
        return;
      }
      if (removedInlineDocs > 0) {
        setMeta(payload);
      }
      lastTimingSavedSigRef.current = timingSignature(payload, entries);
      setSavedRallyStageAlgeSig(JSON.stringify(payload.rallyStageAlgeConfig));
      setFlash(
        removedInlineDocs > 0
          ? "Stages Control saved. Oversized inline notice documents were removed."
          : "Stages Control saved.",
      );
      router.refresh();
    });
  }

  async function flushTimingAutosave() {
    if (timingAutosaveInFlightRef.current) {
      timingAutosaveQueuedRef.current = true;
      return;
    }
    timingAutosaveInFlightRef.current = true;
    try {
      do {
        timingAutosaveQueuedRef.current = false;
        const m = metaRef.current;
        const en = entriesRef.current;
        const genAtStart = timingSaveGenRef.current;
        const sig = timingSignature(m, en);
        if (sig === lastTimingSavedSigRef.current) continue;
        const { payload } = sanitizeMetaForSave(m);
        const last = (() => {
          try {
            return JSON.parse(lastTimingSavedSigRef.current || "{}") as {
              speedRunImportStatus?: typeof payload.speedRunImportStatus;
              rallyStageAlgeConfig?: RallyEvent["rallyStageAlgeConfig"];
            };
          } catch {
            return {};
          }
        })();
        const metaChanged =
          JSON.stringify(payload.speedRunImportStatus) !==
            JSON.stringify(last.speedRunImportStatus ?? null) ||
          JSON.stringify(payload.rallyStageAlgeConfig ?? {}) !==
            JSON.stringify(last.rallyStageAlgeConfig ?? {});

        const res = await saveRallyTimingControl(eventId, {
          meta: payload,
          entries: en,
          includeMeta: metaChanged,
        });
        if (!res.ok) {
          console.error("Timing autosave failed:", res.error);
          break;
        }
        // A newer edit landed while this request was in flight — do not treat this
        // snapshot as authoritative; loop again with the freshest entriesRef.
        if (genAtStart !== timingSaveGenRef.current) {
          timingAutosaveQueuedRef.current = true;
          continue;
        }
        lastTimingSavedSigRef.current = sig;
        if (metaChanged) {
          setSavedRallyStageAlgeSig(JSON.stringify(payload.rallyStageAlgeConfig));
        }
      } while (timingAutosaveQueuedRef.current);
    } catch (e) {
      console.error("Timing autosave failed:", e);
    } finally {
      timingAutosaveInFlightRef.current = false;
    }
  }

  function queueTimingAutosave() {
    if (timingAutosaveTimerRef.current) {
      clearTimeout(timingAutosaveTimerRef.current);
    }
    // Debounce keystrokes so we don't hit the server on every character.
    timingAutosaveTimerRef.current = setTimeout(() => {
      timingAutosaveTimerRef.current = null;
      void flushTimingAutosave();
    }, 450);
  }

  useEffect(() => {
    return () => {
      if (timingAutosaveTimerRef.current) {
        clearTimeout(timingAutosaveTimerRef.current);
      }
    };
  }, []);

  /** Keep `entriesRef` in sync with state (avoids skipped saves when the 2s poll runs before useEffect). */
  function applyTimingEntryUpdate(reducer: (prev: Entry[]) => Entry[]) {
    setEntries((prev) => {
      const next = reducer(prev);
      entriesRef.current = next;
      timingSaveGenRef.current += 1;
      return next;
    });
    queueTimingAutosave();
  }

  function formatTriggerClock(
    timestamp100ns: number,
    timeOffsetMin: number,
    fractionDigits: 2 | 3 = 2,
  ): string {
    const adjusted100ns = timestamp100ns + timeOffsetMin * 60 * 10_000_000;
    const ms = Math.floor(adjusted100ns / 10_000);
    const d = new Date(ms);
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mm = String(d.getUTCMinutes()).padStart(2, "0");
    const ss = String(d.getUTCSeconds()).padStart(2, "0");
    const millis = d.getUTCMilliseconds() % 1000;
    const frac =
      fractionDigits === 3
        ? String(millis).padStart(3, "0")
        : String(Math.floor(millis / 10)).padStart(2, "0");
    return `${hh}:${mm}:${ss}.${frac}`;
  }

  /**
   * Rally stage starts (SS / Shakedown / Qualify) are scheduled on whole minutes.
   * ALGE start clocks fire a few seconds early/late — round to the nearest minute
   * as HH:MM:00.00.
   * Examples: 11:16:59.36 → 11:17:00.00, 11:18:01.06 → 11:18:00.00.
   */
  function roundRallyStartClockToNearestMinute(clock: string): string {
    const m = clock
      .trim()
      .match(/^(\d{1,2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/);
    if (!m) return clock;
    const hh = Number(m[1]);
    const mm = Number(m[2]);
    const ss = Number(m[3]);
    const frac = m[4] ?? "0";
    const msPart =
      frac.length <= 2
        ? Number(frac.padEnd(2, "0")) * 10
        : Number(frac.slice(0, 3).padEnd(3, "0"));
    if (
      [hh, mm, ss, msPart].some((n) => !Number.isFinite(n)) ||
      hh > 23 ||
      mm > 59 ||
      ss > 59
    ) {
      return clock;
    }
    const totalMs = ((hh * 60 + mm) * 60 + ss) * 1000 + msPart;
    const rounded = Math.round(totalMs / 60_000) * 60_000;
    const dayMs = 86_400_000;
    const norm = ((rounded % dayMs) + dayMs) % dayMs;
    const rh = Math.floor(norm / 3_600_000);
    const rm = Math.floor((norm % 3_600_000) / 60_000);
    return `${String(rh).padStart(2, "0")}:${String(rm).padStart(2, "0")}:00.00`;
  }

  async function disconnectStompStream() {
    const c = stompRef.current;
    stompRef.current = null;
    setStreamConnected(false);
    setStreamInfo("Disconnected");
    if (c) await c.deactivate();
  }

  function queueLiveEntriesSave(nextEntries: Entry[]) {
    liveSaveQueuedRef.current = nextEntries;
    if (liveSaveInFlightRef.current) return;
    liveSaveInFlightRef.current = true;
    void (async () => {
      try {
        while (liveSaveQueuedRef.current) {
          const batch = liveSaveQueuedRef.current;
          liveSaveQueuedRef.current = null;
          const genAtStart = timingSaveGenRef.current;
          const res = await replaceEntries(eventId, batch);
          if (!res.ok) {
            console.error("Live timing save failed:", res.error);
            // Retry this batch unless a newer one was already queued.
            if (!liveSaveQueuedRef.current) {
              liveSaveQueuedRef.current = batch;
            }
            await new Promise((r) => setTimeout(r, 400));
            continue;
          }
          // Only mark saved if nothing newer was applied while this write ran.
          if (genAtStart === timingSaveGenRef.current) {
            lastTimingSavedSigRef.current = timingSignature(
              metaRef.current,
              batch,
            );
          } else {
            timingAutosaveQueuedRef.current = true;
            queueTimingAutosave();
          }
        }
      } finally {
        liveSaveInFlightRef.current = false;
      }
    })();
  }

  function applyTriggerTimingValue(
    row: Entry,
    trigger: "start" | "finish",
    triggerTime: string,
    rallyStageId?: string,
  ): Entry {
    if (metaRef.current.type === "rally") {
      const stageId = (rallyStageId ?? rallyTimingStageIdRef.current).trim();
      if (!stageId) return row;
      const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
      const current = blob[stageId] ?? {};
      const stage = stagesRef.current.find((s) => s.id === stageId);
      if (stage && isShakedownStage(stage)) {
        const passCount = getShakedownPassCount(stage);
        const passes = getShakedownPasses(current, passCount);
        const passIndex = findShakedownPassForTrigger(
          passes,
          trigger,
          passCount,
        );
        if (passIndex == null) return row;
        blob[stageId] = setShakedownPass(
          current,
          passIndex,
          trigger === "start"
            ? { start: triggerTime }
            : { finish: triggerTime },
          passCount,
        );
      } else {
        blob[stageId] =
          trigger === "start"
            ? { ...current, startTime: triggerTime }
            : { ...current, finishTime: triggerTime };
      }
      return {
        ...row,
        trialStartTime: JSON.stringify(blob),
        trialFinishTime: "",
        run1StartTime: "",
        run1FinishTime: "",
        run2StartTime: "",
        run2FinishTime: "",
        run3StartTime: "",
        run3FinishTime: "",
      };
    }

    const activeRun = timingRunRef.current;
    if (activeRun === "trial") {
      return trigger === "start"
        ? { ...row, trialStartTime: triggerTime }
        : { ...row, trialFinishTime: triggerTime };
    }
    if (activeRun === "run1") {
      return trigger === "start"
        ? { ...row, run1StartTime: triggerTime }
        : { ...row, run1FinishTime: triggerTime };
    }
    if (activeRun === "run2") {
      return trigger === "start"
        ? { ...row, run2StartTime: triggerTime }
        : { ...row, run2FinishTime: triggerTime };
    }
    return trigger === "start"
      ? { ...row, run3StartTime: triggerTime }
      : { ...row, run3FinishTime: triggerTime };
  }

  async function connectStompStream() {
    const currentMeta = metaRef.current;
    if (currentMeta.type === "rally") {
      const hasAnyRallyDevice = stagesRef.current.some((st) => {
        const cfg = currentMeta.rallyStageAlgeConfig[st.id];
        return Boolean(
          cfg?.startDeviceId?.trim() || cfg?.finishDeviceId?.trim(),
        );
      });
      if (!hasAnyRallyDevice) {
        const msg =
          "Set a Start or Finish Device ID on at least one stage (and click Save devices) before connecting.";
        setFlash(msg);
        setStreamInfo(msg);
        return;
      }
    } else {
      if (!algeStartDeviceId.trim()) {
        const msg = "Set Start Device ID first.";
        setFlash(msg);
        setStreamInfo(msg);
        return;
      }
      if (!algeFinishDeviceId.trim()) {
        const msg = "Set Finish Device ID first.";
        setFlash(msg);
        setStreamInfo(msg);
        return;
      }
    }
    setFlash(null);
    if (stompRef.current) await disconnectStompStream();
    try {
      const [{ Client }, sockJsMod] = await Promise.all([
        import("@stomp/stompjs"),
        import("sockjs-client"),
      ]);
      const SockJS =
        (sockJsMod as unknown as { default?: new (url: string) => WebSocket })
          .default ??
        (sockJsMod as unknown as new (url: string) => WebSocket);
      const customTopic = algeWsTopic.trim();
      const subscriptions: Array<{
        topic: string;
        forcedTrigger: "start" | "finish" | null;
        stageId?: string;
        expectedChannelId?: string;
      }> = [];
      if (customTopic) {
        subscriptions.push({
          topic: customTopic,
          forcedTrigger: currentMeta.type === "rally" ? "finish" : null,
        });
      } else if (currentMeta.type === "rally") {
        for (const stage of stagesRef.current) {
          const cfg = currentMeta.rallyStageAlgeConfig[stage.id];
          if (!cfg) continue;
          const startDeviceId = cfg.startDeviceId.trim();
          const finishDeviceId = cfg.finishDeviceId.trim();
          if (startDeviceId) {
            subscriptions.push({
              topic: `/topic/device/${startDeviceId}/trigger`,
              forcedTrigger: "start",
              stageId: stage.id,
              expectedChannelId: cfg.startChannelId.trim() || "0",
            });
          }
          if (finishDeviceId) {
            subscriptions.push({
              topic: `/topic/device/${finishDeviceId}/trigger`,
              forcedTrigger: "finish",
              stageId: stage.id,
              expectedChannelId: cfg.finishChannelId.trim() || "1",
            });
          }
        }
      } else {
        // Speed: one TIMY often runs both start + finish (ch 0 / ch 1). Subscribe
        // once in that case and route by timingChannel — dual handlers race and
        // can drop the finish write.
        const startDev = algeStartDeviceId.trim();
        const finishDev = algeFinishDeviceId.trim();
        if (startDev && finishDev && startDev === finishDev) {
          subscriptions.push({
            topic: `/topic/device/${startDev}/trigger`,
            forcedTrigger: null,
          });
        } else {
          if (startDev) {
            subscriptions.push({
              topic: `/topic/device/${startDev}/trigger`,
              forcedTrigger: "start",
              expectedChannelId: algeStartChannelId.trim() || "0",
            });
          }
          if (finishDev) {
            subscriptions.push({
              topic: `/topic/device/${finishDev}/trigger`,
              forcedTrigger: "finish",
              expectedChannelId: algeFinishChannelId.trim() || "1",
            });
          }
        }
      }
      const uniqueSubscriptions = subscriptions.filter(
        (s, i, arr) =>
          arr.findIndex(
            (x) =>
              x.topic === s.topic &&
              x.forcedTrigger === s.forcedTrigger &&
              x.stageId === s.stageId,
          ) === i,
      );
      if (uniqueSubscriptions.length === 0) {
        const msg = "No ALGE subscriptions configured. Check device IDs.";
        setFlash(msg);
        setStreamInfo(msg);
        return;
      }
      const topicLabel = uniqueSubscriptions.map((x) => x.topic).join(", ");
      const client = new Client({
        webSocketFactory: () => new SockJS(algeWsEndpoint.trim()),
        connectHeaders: algeWsToken.trim()
          ? { authorization: algeWsToken.trim() }
          : {},
        reconnectDelay: 5000,
      });
      client.onConnect = () => {
        setStreamConnected(true);
        setStreamInfo(`Connected (${topicLabel})`);
        for (const sub of uniqueSubscriptions) {
          client.subscribe(sub.topic, (message) => {
            const run = async () => {
              try {
                setStreamLastPayload(message.body.slice(0, 1000));
                const payload = JSON.parse(message.body) as {
                  dto?: {
                    timestamp?: number | string;
                    timeOffset?: number | string;
                    startNumber?:
                      | {
                          startNumber?: number | string;
                          /** ALGE: MANUAL (keypad) vs SEQUENTIAL (auto bib). */
                          type?: string;
                        }
                      | number
                      | string;
                  };
                };
                const dto = payload?.dto;
                const startNumberObj =
                  dto?.startNumber &&
                  typeof dto.startNumber === "object" &&
                  !Array.isArray(dto.startNumber)
                    ? dto.startNumber
                    : null;
                const startNumberRaw = startNumberObj
                  ? startNumberObj.startNumber
                  : dto?.startNumber;
                let startNumber =
                  typeof startNumberRaw === "number"
                    ? Math.floor(startNumberRaw)
                    : Number.parseInt(String(startNumberRaw ?? ""), 10);
                // MANUAL-only when GPS auto-bib is off; when on, ALGE bib is ignored.
                const bibAssignType = String(startNumberObj?.type ?? "")
                  .trim()
                  .toUpperCase();
                const timestampNum =
                  typeof dto?.timestamp === "number"
                    ? dto.timestamp
                    : Number.parseInt(String(dto?.timestamp ?? ""), 10);
                const timeOffsetNum =
                  typeof dto?.timeOffset === "number"
                    ? dto.timeOffset
                    : Number.parseInt(String(dto?.timeOffset ?? ""), 10);
                const timingChannelRaw =
                  payload?.dto && typeof payload.dto === "object"
                    ? String(
                        (payload.dto as Record<string, unknown>).timingChannel ??
                          "",
                      )
                    : "";
                const timingChannelNum = Number.parseInt(
                  timingChannelRaw.replace(/^[^0-9]*/, ""),
                  10,
                );
                if (Number.isNaN(timestampNum)) {
                  setStreamInfo(
                    `Connected (${topicLabel}) · ${sub.topic} trigger received but could not parse timestamp`,
                  );
                  return;
                }
                if (sub.expectedChannelId && !Number.isNaN(timingChannelNum)) {
                  const expectedChannelNum = Number.parseInt(
                    sub.expectedChannelId.replace(/^[^0-9]*/, ""),
                    10,
                  );
                  if (
                    !Number.isNaN(expectedChannelNum) &&
                    timingChannelNum !== expectedChannelNum
                  ) {
                    setStreamInfo(
                      `Connected (${topicLabel}) · ignored ch ${timingChannelNum} on ${sub.topic} (expect ch ${expectedChannelNum} for ${sub.forcedTrigger ?? "trigger"})`,
                    );
                    return;
                  }
                }
                const mNow = metaRef.current;
                let algeTriggersAllowed = false;
                if (mNow.type === "speed") {
                  algeTriggersAllowed =
                    mNow.speedRunImportStatus[timingRunRef.current] === "live";
                } else if (mNow.type === "rally") {
                  const sid = (sub.stageId ?? rallyTimingStageIdRef.current).trim();
                  const st = sid
                    ? stagesRef.current.find((s) => s.id === sid)
                    : undefined;
                  algeTriggersAllowed = st?.progressStatus === "live";
                }
                if (!algeTriggersAllowed) {
                  const runOrStageHint =
                    mNow.type === "speed"
                      ? `${speedRunIdLabel(timingRunRef.current, mNow.speedBestMode === "best-2-of-3" ? "best-2-of-3" : "fastest-run")} import status is not Live (ALGE only when Live; use manual entry when Completed or Scheduled)`
                      : (() => {
                          const sid = (
                            sub.stageId ?? rallyTimingStageIdRef.current
                          ).trim();
                          const st = sid
                            ? stagesRef.current.find((s) => s.id === sid)
                            : undefined;
                          const label = st
                            ? `${stageControlLabel(st, stagesRef.current)} (${st.progressStatus})`
                            : "selected stage";
                          return `${label} is not Live — set the stage to Live on the Stages tab for ALGE (Completed = manual only)`;
                        })();
                  setStreamInfo(
                    `Connected (${topicLabel}) · trigger ignored: ${runOrStageHint} (${sub.topic})`,
                  );
                  return;
                }
                const activeRallyStageId =
                  metaRef.current.type === "rally"
                    ? (sub.stageId ?? rallyTimingStageIdRef.current)
                    : undefined;
                const activeRallyStage = activeRallyStageId
                  ? stagesRef.current.find((s) => s.id === activeRallyStageId)
                  : undefined;
                const startChannelNum = Number.parseInt(
                  (
                    (metaRef.current.type === "rally" && activeRallyStageId
                      ? metaRef.current.rallyStageAlgeConfig[activeRallyStageId]
                          ?.startChannelId
                      : algeStartChannelId) ?? "0"
                  ).replace(/^[^0-9]*/, ""),
                  10,
                );
                const finishChannelNum = Number.parseInt(
                  (
                    (metaRef.current.type === "rally" && activeRallyStageId
                      ? metaRef.current.rallyStageAlgeConfig[activeRallyStageId]
                          ?.finishChannelId
                      : algeFinishChannelId) ?? "1"
                  ).replace(/^[^0-9]*/, ""),
                  10,
                );
                // Separate start/finish device subs already carry forcedTrigger after
                // channel filter. Same-device (forcedTrigger null) routes by timingChannel.
                let activeTrigger: "start" | "finish" | null = sub.forcedTrigger;
                if (activeTrigger == null && !Number.isNaN(timingChannelNum)) {
                  if (
                    !Number.isNaN(finishChannelNum) &&
                    timingChannelNum === finishChannelNum
                  ) {
                    activeTrigger = "finish";
                  } else if (
                    !Number.isNaN(startChannelNum) &&
                    timingChannelNum === startChannelNum
                  ) {
                    activeTrigger = "start";
                  }
                }
                if (activeTrigger == null) {
                  setStreamInfo(
                    `Connected (${topicLabel}) · ignored trigger: cannot tell start vs finish (ch=${timingChannelRaw || "?"} · set Start/Finish Channel or use separate devices) (${sub.topic})`,
                  );
                  return;
                }

                const gpsAuto =
                  mNow.gpsAlgeAutoBib === true && mNow.type === "rally";
                let gpsNote = "";
                if (gpsAuto) {
                  const stageCfg = activeRallyStageId
                    ? mNow.rallyStageAlgeConfig[activeRallyStageId]
                    : undefined;
                  const gpsSectionId = (stageCfg?.gpsSectionId ?? "").trim();
                  const gpsHit = await fetchNearestGpsCar({
                    gpsServerUrl: mNow.gpsServerUrl ?? "",
                    sectionId: gpsSectionId,
                    point: activeTrigger,
                    radiusM: 500,
                  });
                  if (!gpsHit.ok) {
                    setStreamInfo(
                      `Connected (${topicLabel}) · GPS auto-bib: ${gpsHit.error} · ALGE bib ignored (${sub.topic})`,
                    );
                    return;
                  }
                  startNumber = gpsHit.carNumber;
                  gpsNote = ` · GPS #${startNumber} @ ${gpsHit.distanceM}m${
                    gpsHit.pointLabel ? ` (${gpsHit.pointLabel})` : ""
                  }`;
                } else {
                  if (Number.isNaN(startNumber)) {
                    setStreamInfo(
                      `Connected (${topicLabel}) · ${sub.topic} trigger received but could not parse start/timestamp`,
                    );
                    return;
                  }
                  // GPS off: accept keypad MANUAL (and missing type — some ALGE
                  // payloads omit it). Still ignore SEQUENTIAL auto-bib.
                  const isSequential =
                    bibAssignType === "SEQUENTIAL" ||
                    bibAssignType === "SEQ" ||
                    bibAssignType.startsWith("SEQ");
                  const isManual =
                    !bibAssignType ||
                    bibAssignType === "MANUAL" ||
                    bibAssignType.startsWith("MANUAL") ||
                    bibAssignType === "KEYPAD";
                  if (isSequential || !isManual) {
                    setStreamInfo(
                      `Connected (${topicLabel}) · ignored #${startNumber} (${bibAssignType || "no type"} — SEQUENTIAL/auto bib ignored; use MANUAL keypad) (${sub.topic})`,
                    );
                    return;
                  }
                }

                const clockDigits: 2 | 3 =
                  activeRallyStage && isPreEventStage(activeRallyStage) ? 3 : 2;
                const rawTriggerTime = formatTriggerClock(
                  timestampNum,
                  Number.isNaN(timeOffsetNum) ? 0 : timeOffsetNum,
                  clockDigits,
                );
                // All rally stage starts (SS, Shakedown, Qualify) round to the nearest minute.
                // Finish times stay exact (incl. thousandths on Shakedown/Qualify).
                const triggerTime =
                  metaRef.current.type === "rally" && activeTrigger === "start"
                    ? roundRallyStartClockToNearestMinute(rawTriggerTime)
                    : rawTriggerTime;
                // Apply from entriesRef (serialized via algeTriggerChainRef) — do not
                // rely on setState updater side effects, which can run later and skip saves.
                const prevEntries = entriesRef.current;
                let matched = false;
                let applied = false;
                const nextEntries = prevEntries.map((x) => {
                  if (Math.floor(Number(x.startNumber)) !== startNumber) return x;
                  matched = true;
                  const updated = applyTriggerTimingValue(
                    x,
                    activeTrigger,
                    triggerTime,
                    activeRallyStageId,
                  );
                  if (updated !== x) applied = true;
                  return updated;
                });
                if (matched && applied) {
                  entriesRef.current = nextEntries;
                  timingSaveGenRef.current += 1;
                  setEntries(nextEntries);
                  queueLiveEntriesSave(nextEntries);
                  queueTimingAutosave();
                }
                setStreamInfo(
                  matched && applied
                    ? `Connected (${topicLabel}) · #${startNumber} ${activeTrigger}=${triggerTime}${
                        triggerTime !== rawTriggerTime
                          ? ` (from ${rawTriggerTime})`
                          : ""
                      }${gpsNote} (${sub.topic})`
                    : matched
                      ? `Connected (${topicLabel}) · #${startNumber} ${activeTrigger} ignored (no open slot / stage) (${sub.topic})`
                      : `Connected (${topicLabel}) · trigger for #${startNumber} received, but no matching entry${gpsNote} (${sub.topic})`,
                );
              } catch (e) {
                setStreamInfo(
                  `Connected (${topicLabel}) · could not parse trigger from ${sub.topic}: ${e instanceof Error ? e.message : "unknown error"}`,
                );
              }
            };
            algeTriggerChainRef.current = algeTriggerChainRef.current
              .then(run)
              .catch(() => undefined);
          });
        }
      };
      client.onStompError = (frame) => {
        setStreamInfo(`STOMP error: ${frame.headers.message ?? "Unknown error"}`);
      };
      client.onWebSocketClose = () => {
        setStreamConnected(false);
      };
      stompRef.current = client;
      client.activate();
    } catch (e) {
      setFlash(
        `Failed to connect STOMP: ${e instanceof Error ? e.message : "Unknown error"}`,
      );
    }
  }

  useEffect(() => {
    return () => {
      void disconnectStompStream();
    };
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (activeTab !== "timing") return;
      if (metaRef.current.type !== "speed" && metaRef.current.type !== "rally") return;
      queueTimingAutosave();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [activeTab]);

  function confirmDelete() {
    if (
      !window.confirm(
        "Delete this event and all its stages and entries? This cannot be undone.",
      )
    ) {
      return;
    }
    startTransition(async () => {
      await deleteEvent(eventId);
      router.push("/admin/events");
      router.refresh();
    });
  }

  function addStage() {
    const competitive = stages.filter(isCompetitiveStage);
    const nextSsNumber = competitive.length + 1;
    const lastCompetitive = competitive[competitive.length - 1];
    const defaultLeg =
      lastCompetitive && lastCompetitive.leg >= 1 ? lastCompetitive.leg : 1;
    setStages((prev) =>
      reindexStagesInKindOrder([
        ...prev,
        {
          id: crypto.randomUUID(),
          name: `SS ${nextSsNumber}`,
          order: prev.length + 1,
          leg: defaultLeg,
          kind: "ss",
          distanceKm: null,
          firstCarStartTime: null,
          progressStatus: "pending",
        },
      ]),
    );
  }

  function moveStage(id: string, dir: -1 | 1) {
    const list = [...sortedStages];
    const i = list.findIndex((s) => s.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= list.length) return;
    const a = list[i]!;
    const b = list[j]!;
    // Keep Shakedown / Qualify pinned above competitive SS.
    if (isPreEventStage(a) || isPreEventStage(b)) {
      if ((a.kind ?? "ss") !== (b.kind ?? "ss")) return;
    }
    list[i] = b;
    list[j] = a;
    setStages(reindexStagesInKindOrder(list));
  }

  function removeStage(id: string) {
    setStages((prev) => {
      const target = prev.find((s) => s.id === id);
      if (target && isPreEventStage(target)) {
        // Use the Shakedown / Qualify checkboxes instead.
        return prev;
      }
      return reindexStagesInKindOrder(prev.filter((s) => s.id !== id));
    });
  }

  function addEntry() {
    setEntries((prev) => [
      ...prev,
      {
        id: crypto.randomUUID(),
        startNumber:
          prev.length === 0
            ? 1
            : Math.max(...prev.map((e) => e.startNumber)) + 1,
        entrance: "",
        start: true,
        trialStartTime: "",
        trialFinishTime: "",
        run1StartTime: "",
        run1FinishTime: "",
        run2StartTime: "",
        run2FinishTime: "",
        run3StartTime: "",
        run3FinishTime: "",
        driver: "",
        coDriver: "",
        car: "",
        class: "",
        driverCountryCode: "",
        coDriverCountryCode: "",
        series: "merc",
        cyNational: false,
        mixNovice: false,
      },
    ]);
  }

  function removeEntry(id: string) {
    setEntries((prev) => prev.filter((e) => e.id !== id));
  }

  async function downloadEntriesImportTemplate() {
    setFlash(null);
    const columns: string[] = [
      "#",
      "Entrance",
      "Drv",
      "Co",
      "Driver",
      "Co-driver",
      "Car",
      "Class",
    ];
    if (dualSeriesEvent) {
      columns.push("Series", "CY NATIONAL");
    }
    columns.push("Start");
    const exampleRow: string[] = [
      "1",
      "",
      "CY",
      "CY",
      "Driver Name",
      "Co-driver Name",
      "Car / Make",
      "RC2",
    ];
    if (dualSeriesEvent) {
      exampleRow.push("MERC", "No");
    }
    exampleRow.push("Yes");
    try {
      await downloadExcelTable({
        fileName: `${(meta.name || "event").trim() || "event"}-entries-import-template`,
        sheetName: "Entries",
        columns,
        rows: [exampleRow],
      });
      setFlash(
        dualSeriesEvent
          ? "Template downloaded. Series = MERC or NATIONAL; CY NATIONAL = Yes or No; Start = Yes or No. Drv/Co = 2-letter country codes (e.g. CY)."
          : "Template downloaded. Start = Yes or No. Drv/Co = 2-letter country codes (e.g. CY).",
      );
    } catch (e) {
      setFlash(
        `Template download failed: ${e instanceof Error ? e.message : "Unknown error"}`,
      );
    }
  }

  async function importEntriesFromExcel(file: File) {
    setFlash(null);
    try {
      const XLSX = await import("xlsx");
      const buf = await file.arrayBuffer();
      const wb = XLSX.read(buf, { type: "array" });
      const firstSheetName = wb.SheetNames[0];
      if (!firstSheetName) {
        setFlash("Excel import failed: no sheet found.");
        return;
      }
      const ws = wb.Sheets[firstSheetName];
      const grid = XLSX.utils.sheet_to_json<unknown[]>(ws, {
        header: 1,
        defval: "",
        blankrows: false,
      });
      if (!Array.isArray(grid) || grid.length === 0) {
        setFlash("Excel import failed: no rows found.");
        return;
      }

      const norm = (v: unknown) =>
        String(v ?? "")
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "");
      const toStringValue = (v: unknown) => String(v ?? "").trim();
      const parseStart = (v: unknown) => {
        const s = toStringValue(v).toLowerCase();
        if (!s) return true;
        if (["no", "n", "false", "0"].includes(s)) return false;
        return true;
      };

      const headerRow = (grid[0] ?? []) as unknown[];
      const dataRows = grid.slice(1).filter((row) => {
        if (!Array.isArray(row)) return false;
        return row.some((cell) => toStringValue(cell) !== "");
      });
      if (dataRows.length === 0) {
        setFlash("Excel import failed: no data rows found.");
        return;
      }

      const headerIndexMap = new Map<string, number>();
      headerRow.forEach((header, idx) => {
        const key = norm(header);
        if (!key) return;
        if (!headerIndexMap.has(key)) headerIndexMap.set(key, idx);
      });
      const aliasesToIndexes = (aliases: string[]): number[] => {
        return aliases
          .map((a) => headerIndexMap.get(norm(a)))
          .filter((idx): idx is number => typeof idx === "number");
      };
      const readCell = (row: unknown[], aliases: string[]) => {
        const indexes = aliasesToIndexes(aliases);
        for (const idx of indexes) {
          const v = row[idx];
          if (toStringValue(v) !== "") return v;
        }
        return "";
      };

      const importedRows: Array<Omit<Entry, "id">> = dataRows.map((rowRaw, idx) => {
        const row = Array.isArray(rowRaw) ? rowRaw : [];
        const startNumberRaw = readCell(row, [
          "#",
          "No",
          "Number",
          "Start Number",
          "StartNumber",
        ]);
        const startNumberParsed = Number.parseInt(
          toStringValue(startNumberRaw),
          10,
        );
        const startNumber = Number.isNaN(startNumberParsed)
          ? idx + 1
          : startNumberParsed;
        return {
          startNumber,
          entrance: toStringValue(readCell(row, ["Entrance"])),
          start: parseStart(readCell(row, ["Start"])),
          trialStartTime: "",
          trialFinishTime: "",
          run1StartTime: "",
          run1FinishTime: "",
          run2StartTime: "",
          run2FinishTime: "",
          run3StartTime: "",
          run3FinishTime: "",
          driver: toStringValue(readCell(row, ["Driver", "Driver Name"])),
          coDriver: toStringValue(
            readCell(row, ["Co-driver", "Codriver", "Co Driver", "Navigator"]),
          ),
          car: toStringValue(readCell(row, ["Car", "Vehicle"])),
          class: toStringValue(readCell(row, ["Class", "Category"])),
          driverCountryCode: normalizeCountryCode(
            readCell(row, ["Drv", "Driver Country", "Driver Country Code"]),
          ),
          coDriverCountryCode: normalizeCountryCode(
            readCell(row, ["Co", "Co-driver Country", "Co-driver Country Code"]),
          ),
          series: normalizeRallySeries(
            readCell(row, ["Series", "MERC/NATIONAL", "Championship"]),
          ),
          cyNational: normalizeCyNational(
            readCell(row, [
              "CY NATIONAL",
              "Cy National",
              "Cyprus National",
              "Cyprus Championship",
            ]),
          ),
          mixNovice: normalizeMixNovice(
            readCell(row, ["Mix/Novice", "Mix Novice", "Mix", "Novice"]),
          ),
        };
      });

      setEntries((prev) => {
        const byStartNo = new Map<number, Entry>();
        for (const existing of prev) {
          byStartNo.set(existing.startNumber, existing);
        }
        for (const row of importedRows) {
          const existing = byStartNo.get(row.startNumber);
          byStartNo.set(row.startNumber, {
            id: existing?.id ?? crypto.randomUUID(),
            ...row,
          });
        }
        return [...byStartNo.values()].sort((a, b) => a.startNumber - b.startNumber);
      });
      setFlash(
        `Imported ${importedRows.length} rows from "${file.name}". Click Save entries to publish.`,
      );
    } catch (e) {
      setFlash(
        `Excel import failed: ${e instanceof Error ? e.message : "Unknown error"}`,
      );
    }
  }

  async function uploadLogoFile(file: File) {
    setLogoUploadError(null);
    setLogoUploading(true);
    try {
      const fd = new FormData();
      fd.set("file", file);
      const res = await fetch("/api/uploads/rally-logo", {
        method: "POST",
        body: fd,
      });
      const data = (await res.json()) as { url?: string; error?: string };
      if (!res.ok || !data.url) {
        setLogoUploadError(data.error ?? "Upload failed.");
        return;
      }
      setMeta((m) => ({ ...m, logoUrl: data.url! }));
      setFlash("Logo uploaded. Click Save details to publish it.");
    } catch {
      setLogoUploadError("Upload failed. Please try again.");
    } finally {
      setLogoUploading(false);
    }
  }

  const officialNoticeCategoryOptions = useMemo(() => {
    const fromDocs = meta.officialNoticeDocuments
      .map((x) => x.category?.trim() ?? "")
      .filter(Boolean);
    const merged = new Set<string>([
      ...NOTICE_BOARD_DEFAULT_CATEGORIES,
      ...meta.officialNoticeCustomCategories,
      ...fromDocs,
    ]);
    return [...merged];
  }, [meta.officialNoticeCustomCategories, meta.officialNoticeDocuments]);

  function addOfficialNoticeCustomCategory() {
    const value = newCustomCategory.trim();
    if (!value) return;
    if (
      NOTICE_BOARD_DEFAULT_CATEGORIES.includes(
        value as (typeof NOTICE_BOARD_DEFAULT_CATEGORIES)[number],
      )
    ) {
      setFlash(`"${value}" is a built-in category and cannot be added again.`);
      setNewCustomCategory("");
      return;
    }
    setMeta((m) => {
      if (m.officialNoticeCustomCategories.includes(value)) return m;
      return {
        ...m,
        officialNoticeCustomCategories: [...m.officialNoticeCustomCategories, value],
      };
    });
    setNewDocCategory(value);
    setNewCustomCategory("");
  }

  /** Remove a custom (or document-only) category; built-in categories stay. Docs move to Other. */
  function removeOfficialNoticeCategory(category: string) {
    const value = category.trim();
    if (!value) return;
    if (
      NOTICE_BOARD_DEFAULT_CATEGORIES.includes(
        value as (typeof NOTICE_BOARD_DEFAULT_CATEGORIES)[number],
      )
    ) {
      setFlash(`"${value}" is a built-in category and cannot be deleted.`);
      return;
    }
    const usedCount = meta.officialNoticeDocuments.filter(
      (d) => (d.category ?? "").trim() === value,
    ).length;
    if (
      usedCount > 0 &&
      !window.confirm(
        `"${value}" is used by ${usedCount} document(s). Delete it and move those to "Other"?`,
      )
    ) {
      return;
    }
    setMeta((m) => ({
      ...m,
      officialNoticeCustomCategories: m.officialNoticeCustomCategories.filter(
        (c) => c !== value,
      ),
      officialNoticeDocuments: m.officialNoticeDocuments.map((doc) =>
        (doc.category ?? "").trim() === value ? { ...doc, category: "Other" } : doc,
      ),
    }));
    if (newDocCategory === value) {
      setNewDocCategory("Other");
    }
    setFlash(
      usedCount > 0
        ? `Category "${value}" deleted. ${usedCount} document(s) moved to Other. Save notice board to publish.`
        : `Category "${value}" deleted. Save notice board to publish.`,
    );
  }

  const removableNoticeCategories = useMemo(() => {
    const defaults = new Set<string>(NOTICE_BOARD_DEFAULT_CATEGORIES);
    return officialNoticeCategoryOptions.filter((c) => !defaults.has(c));
  }, [officialNoticeCategoryOptions]);

  function removeOfficialNoticeDocument(id: string) {
    setMeta((m) => ({
      ...m,
      officialNoticeDocuments: m.officialNoticeDocuments.filter((x) => x.id !== id),
    }));
    if (editingNoticeDocId === id) {
      cancelEditOfficialNoticeDocument();
    }
  }

  function cancelEditOfficialNoticeDocument() {
    setEditingNoticeDocId(null);
    setNewDocTitle("");
    setNewDocUrl("");
    setNewDocPassword("");
    setNewDocCategory(NOTICE_BOARD_DEFAULT_CATEGORIES[0]);
    setDocUploadError(null);
  }

  function startEditOfficialNoticeDocument(
    doc: RallyEvent["officialNoticeDocuments"][number],
  ) {
    setDocUploadError(null);
    setEditingNoticeDocId(doc.id);
    setNewDocTitle(doc.title);
    setNewDocCategory(doc.category || NOTICE_BOARD_DEFAULT_CATEGORIES[0]);
    setNewDocUrl(doc.url);
    setNewDocPassword(doc.password ?? "");
  }

  function parseOfficialNoticeHttpUrl(rawUrl: string): URL | null {
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      setDocUploadError("Enter a document URL.");
      return null;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      setDocUploadError("Invalid URL. Use full link, e.g. https://example.com/doc.pdf");
      return null;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      setDocUploadError("Only http/https links are allowed.");
      return null;
    }
    return parsed;
  }

  function ensureNoticeCategoryInMeta(
    m: typeof meta,
    category: string,
  ): string[] {
    if (
      NOTICE_BOARD_DEFAULT_CATEGORIES.includes(
        category as (typeof NOTICE_BOARD_DEFAULT_CATEGORIES)[number],
      ) ||
      m.officialNoticeCustomCategories.includes(category)
    ) {
      return m.officialNoticeCustomCategories;
    }
    return [...m.officialNoticeCustomCategories, category];
  }

  function addOfficialNoticeLink() {
    setDocUploadError(null);
    const parsed = parseOfficialNoticeHttpUrl(newDocUrl);
    if (!parsed) return;
    const title = newDocTitle.trim() || parsed.pathname.split("/").pop() || parsed.hostname;
    const category = newDocCategory.trim() || "Other";
    const fromPath = decodeURIComponent(parsed.pathname.split("/").pop() || "").trim();
    const fileName = fromPath || parsed.hostname;
    const password = newDocPassword.trim().slice(0, 120);
    setMeta((m) => ({
      ...m,
      officialNoticeDocuments: [
        {
          id: crypto.randomUUID(),
          title,
          category,
          url: parsed.toString(),
          fileName,
          uploadedAt: new Date().toISOString(),
          password,
        },
        ...m.officialNoticeDocuments,
      ],
      officialNoticeCustomCategories: ensureNoticeCategoryInMeta(m, category),
    }));
    setNewDocTitle("");
    setNewDocUrl("");
    setNewDocPassword("");
    setFlash("Link added. Click Save notice board to publish it.");
  }

  function updateOfficialNoticeLink() {
    setDocUploadError(null);
    if (!editingNoticeDocId) return;
    const parsed = parseOfficialNoticeHttpUrl(newDocUrl);
    if (!parsed) return;
    const title = newDocTitle.trim() || parsed.pathname.split("/").pop() || parsed.hostname;
    const category = newDocCategory.trim() || "Other";
    const fromPath = decodeURIComponent(parsed.pathname.split("/").pop() || "").trim();
    const fileName = fromPath || parsed.hostname;
    const password = newDocPassword.trim().slice(0, 120);
    const id = editingNoticeDocId;
    setMeta((m) => ({
      ...m,
      officialNoticeDocuments: m.officialNoticeDocuments.map((doc) =>
        doc.id === id
          ? {
              ...doc,
              title,
              category,
              url: parsed.toString(),
              fileName,
              password,
            }
          : doc,
      ),
      officialNoticeCustomCategories: ensureNoticeCategoryInMeta(m, category),
    }));
    cancelEditOfficialNoticeDocument();
    setFlash("Entry updated. Click Save notice board to publish it.");
  }

  async function uploadOfficialNoticeDocument(file: File) {
    setDocUploadError(null);
    if (editingNoticeDocId) {
      setDocUploadError("Finish or cancel the current edit before uploading a new file.");
      return;
    }
    const title = newDocTitle.trim() || file.name;
    const category = newDocCategory.trim() || "Other";
    setDocUploading(true);
    try {
      const fd = new FormData();
      fd.set("file", file);
      fd.set("title", title);
      fd.set("category", category);
      const res = await fetch("/api/uploads/official-notice-document", {
        method: "POST",
        body: fd,
      });
      const data = (await res.json()) as { url?: string; fileName?: string; error?: string };
      if (!res.ok || !data.url) {
        setDocUploadError(data.error ?? "Document upload failed.");
        return;
      }
      const uploadedDoc: RallyEvent["officialNoticeDocuments"][number] = {
        id: crypto.randomUUID(),
        title,
        category,
        url: data.url,
        fileName: data.fileName?.trim() || file.name,
        uploadedAt: new Date().toISOString(),
        password: newDocPassword.trim().slice(0, 120),
      };
      let nextMeta = meta;
      setMeta((m) => {
        nextMeta = {
          ...m,
          officialNoticeDocuments: [uploadedDoc, ...m.officialNoticeDocuments],
          officialNoticeCustomCategories: ensureNoticeCategoryInMeta(m, category),
        };
        return nextMeta;
      });
      setNewDocTitle("");
      setNewDocPassword("");
      const { payload, removedInlineDocs } = sanitizeMetaForSave(nextMeta);
      if (removedInlineDocs > 0) {
        setMeta(payload);
        setFlash(
          `Upload saved locally, but ${removedInlineDocs} oversized inline document(s) were blocked. Click Save notice board.`,
        );
        return;
      }
      const saveRes = await updateEventMeta(eventId, payload);
      if (!saveRes.ok) {
        setFlash(
          `Document uploaded, but publish failed: ${saveRes.error}. Click Save notice board.`,
        );
        return;
      }
      setFlash("Document uploaded and published to the Official Notice Board.");
      router.refresh();
    } catch {
      setDocUploadError("Document upload failed. Please try again.");
    } finally {
      setDocUploading(false);
    }
  }

  const speedBestMode: SpeedBestMode =
    meta.speedBestMode === "best-2-of-3" ? "best-2-of-3" : "fastest-run";
  const speedLabels = speedRunLabels(speedBestMode);
  const timingRunLabel =
    timingRun === "trial"
      ? speedLabels.trial
      : timingRun === "run1"
        ? speedLabels.run1
        : timingRun === "run2"
          ? speedLabels.run2
          : speedLabels.run3;
  const selectedLegEndLeg =
    meta.type === "rally" ? parseLegEndTimingId(rallyTimingStageId) : null;
  const isLegEndTiming = selectedLegEndLeg != null;
  const selectedRallyTimingStage =
    meta.type === "rally" && !isLegEndTiming
      ? sortedStages.find((s) => s.id === rallyTimingStageId) ??
        sortedStages[0] ??
        null
      : null;
  const timingPickerItems = useMemo(
    () => (meta.type === "rally" ? buildTimingPickerItems(sortedStages) : []),
    [meta.type, sortedStages],
  );
  const timingFractionDigits: 2 | 3 =
    selectedRallyTimingStage && isPreEventStage(selectedRallyTimingStage)
      ? 3
      : 2;
  const timingClockPlaceholder =
    timingFractionDigits === 3 ? "HH:mm:ss.ccc" : "HH:mm:ss.cc";
  const timingClockTitle =
    timingFractionDigits === 3
      ? "24-hour format: HH:mm, HH:mm:ss or HH:mm:ss.ccc"
      : "24-hour format: HH:mm, HH:mm:ss or HH:mm:ss.cc";
  const selectedRallyStageAlgeConfig =
    meta.type === "rally" && selectedRallyTimingStage
      ? getRallyStageAlgeConfig(selectedRallyTimingStage.id)
      : DEFAULT_RALLY_STAGE_ALGE_CONFIG;
  const isShakedownTiming =
    !!selectedRallyTimingStage && isShakedownStage(selectedRallyTimingStage);
  /** Rally2 only on competitive LEG 1 SS (not LEG 2+, Shakedown, or Qualify). */
  const isRally2Timing =
    !!selectedRallyTimingStage && stageAllowsRally2(selectedRallyTimingStage);
  const shakedownTimingPassCount: ShakedownPassCount = isShakedownTiming
    ? getShakedownPassCount(selectedRallyTimingStage)
    : 3;
  const shakedownTimingPassIndexes = shakedownPassIndexes(
    shakedownTimingPassCount,
  );
  const timingStartField: keyof Entry =
    timingRun === "trial"
      ? "trialStartTime"
      : timingRun === "run1"
        ? "run1StartTime"
        : timingRun === "run2"
          ? "run2StartTime"
          : "run3StartTime";
  const timingFinishField: keyof Entry =
    timingRun === "trial"
      ? "trialFinishTime"
      : timingRun === "run1"
        ? "run1FinishTime"
        : timingRun === "run2"
          ? "run2FinishTime"
          : "run3FinishTime";
  const timingRunStatus = meta.speedRunImportStatus[timingRun];
  /** Competitive stages grouped by LEG (for LEG print buttons). */
  const rallyPrintLegs = useMemo(() => {
    if (meta.type !== "rally") return [];
    const byLeg = new Map<number, Stage[]>();
    for (const s of competitiveStages(stages)) {
      const leg = typeof s.leg === "number" && s.leg >= 1 ? Math.floor(s.leg) : 1;
      byLeg.set(leg, [...(byLeg.get(leg) ?? []), s]);
    }
    return [...byLeg.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([leg, stagesInLeg]) => ({ leg, stagesInLeg }));
  }, [meta.type, stages]);
  function printSelectedRallyStage(mode: "ss" | "overall", stage: Stage) {
    void printRallyStageResultsPdf({
      eventName: meta.name || "Event",
      logoUrl: meta.logoUrl ?? "",
      entries: entries.filter((e) => e.start !== false),
      stage,
      allStages: sortedStages,
      mode,
      clerkOfTheCourse: meta.clerkOfTheCourse,
    });
  }
  function printRallyLeg(leg: number, _stagesInLeg: Stage[]) {
    // Normal MERC/LOCAL (and other) LEG sheets: LEG2+ includes prior legs.
    // Cyprus Challenge uses its own per-leg prints (non-cumulative).
    const stagesForSheet = competitiveStagesForLegResults(stages, leg);
    void printRallyLegResultsPdf({
      eventName: meta.name || "Event",
      logoUrl: meta.logoUrl ?? "",
      entries: entries.filter((e) => e.start !== false),
      leg,
      stagesInLeg: stagesForSheet,
      allStages: sortedStages,
      clerkOfTheCourse: meta.clerkOfTheCourse,
    });
  }
  function printSpeedRun(runId: SpeedPrintRunId, label: string) {
    void printSpeedRunResultsPdf({
      eventName: meta.name || "Event",
      logoUrl: meta.logoUrl ?? "",
      entries: entries.filter((e) => e.start !== false),
      runId,
      label,
      speedBestMode,
      clerkOfTheCourse: meta.clerkOfTheCourse,
    });
  }
  const getTimingValuesForEntry = (
    row: Entry,
    passIndex?: ShakedownPassIndex,
  ): {
    startValue: string;
    finishValue: string;
    penaltyValue: string;
    penaltyNoteValue: string;
    rally2: boolean;
  } => {
    if (meta.type !== "rally") {
      return {
        startValue: (row[timingStartField] as string) ?? "",
        finishValue: (row[timingFinishField] as string) ?? "",
        penaltyValue: "",
        penaltyNoteValue: "",
        rally2: false,
      };
    }
    if (!selectedRallyTimingStage) {
      return {
        startValue: "",
        finishValue: "",
        penaltyValue: "",
        penaltyNoteValue: "",
        rally2: false,
      };
    }
    const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
    const current = blob[selectedRallyTimingStage.id] ?? {};
    if (passIndex != null && isShakedownStage(selectedRallyTimingStage)) {
      const passCount = getShakedownPassCount(selectedRallyTimingStage);
      const pass = getShakedownPasses(current, passCount)[passIndex - 1] ?? {
        startTime: "",
        finishTime: "",
      };
      return {
        startValue: pass.startTime?.trim() ?? "",
        finishValue: pass.finishTime?.trim() ?? "",
        penaltyValue: "",
        penaltyNoteValue: "",
        rally2: false,
      };
    }
    return {
      startValue: current.startTime?.trim() ?? "",
      finishValue: current.finishTime?.trim() ?? "",
      penaltyValue: current.penalty?.trim() ?? "",
      penaltyNoteValue: current.penaltyNote?.trim() ?? "",
      rally2: current.rally2 === true,
    };
  };
  const updateEntryTimingValues = (
    row: Entry,
    startValue: string,
    finishValue: string,
    passIndex?: ShakedownPassIndex,
  ): Entry => {
    if (meta.type !== "rally") {
      return {
        ...row,
        [timingStartField]: startValue,
        [timingFinishField]: finishValue,
      };
    }
    if (!selectedRallyTimingStage) return row;
    const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
    const current = blob[selectedRallyTimingStage.id] ?? {};
    if (passIndex != null && isShakedownStage(selectedRallyTimingStage)) {
      blob[selectedRallyTimingStage.id] = setShakedownPass(
        current,
        passIndex,
        {
          start: startValue,
          finish: finishValue,
        },
        getShakedownPassCount(selectedRallyTimingStage),
      );
    } else {
      blob[selectedRallyTimingStage.id] = {
        startTime: startValue,
        finishTime: finishValue,
        penalty: current.penalty ?? "",
        penaltyNote: current.penaltyNote ?? "",
        ...(current.rally2 ? { rally2: true } : {}),
        ...(current.passes ? { passes: current.passes } : {}),
      };
    }
    return {
      ...row,
      trialStartTime: JSON.stringify(blob),
      trialFinishTime: "",
      run1StartTime: "",
      run1FinishTime: "",
      run2StartTime: "",
      run2FinishTime: "",
      run3StartTime: "",
      run3FinishTime: "",
    };
  };
  const updateEntryTimingPenaltyValues = (
    row: Entry,
    penaltyValue: string,
    penaltyNoteValue: string,
  ): Entry => {
    if (meta.type !== "rally" || !selectedRallyTimingStage) return row;
    const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
    const current = blob[selectedRallyTimingStage.id] ?? {};
    const jumpStartReason = `Jump Start ${stageControlLabel(selectedRallyTimingStage, sortedStages).replace(/\s+/g, "")}`;
    const trimmedNote = penaltyNoteValue.trim();
    const isDefaultJumpStart =
      !trimmedNote ||
      /^Jump Start SS\d+$/i.test(trimmedNote);
    const nextNote = !penaltyValue.trim()
      ? isDefaultJumpStart
        ? ""
        : trimmedNote
      : trimmedNote && !isDefaultJumpStart
        ? trimmedNote
        : jumpStartReason;
    blob[selectedRallyTimingStage.id] = {
      startTime: current.startTime ?? "",
      finishTime: current.finishTime ?? "",
      penalty: penaltyValue,
      penaltyNote: nextNote,
      ...(current.rally2 ? { rally2: true } : {}),
      ...(current.passes ? { passes: current.passes } : {}),
    };
    return {
      ...row,
      trialStartTime: JSON.stringify(blob),
      trialFinishTime: "",
      run1StartTime: "",
      run1FinishTime: "",
      run2StartTime: "",
      run2FinishTime: "",
      run3StartTime: "",
      run3FinishTime: "",
    };
  };
  const clearRally2ForEntry = (entryId: string) => {
    if (!isRally2Timing || !selectedRallyTimingStage) return;
    applyTimingEntryUpdate((prev) =>
      prev.map((row) => {
        if (row.id !== entryId) return row;
        const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
        const current = blob[selectedRallyTimingStage.id] ?? {};
        // Drop notional clocks with the flag; keep jump-start penalty fields.
        blob[selectedRallyTimingStage.id] = {
          startTime: "",
          finishTime: "",
          penalty: current.penalty ?? "",
          penaltyNote: current.penaltyNote ?? "",
          ...(current.passes ? { passes: current.passes } : {}),
        };
        return {
          ...row,
          trialStartTime: JSON.stringify(blob),
          trialFinishTime: "",
          run1StartTime: "",
          run1FinishTime: "",
          run2StartTime: "",
          run2FinishTime: "",
          run3StartTime: "",
          run3FinishTime: "",
        };
      }),
    );
  };
  const openRally2Modal = (entryId: string) => {
    if (!isRally2Timing || !selectedRallyTimingStage) return;
    const entry = entries.find((e) => e.id === entryId);
    if (!entry) return;
    const refs = listRally2ClassBestRefs(
      entries,
      selectedRallyTimingStage,
      entryId,
    );
    const ownClass = (entry.class ?? "").trim();
    const ownRef = findRally2ClassBestRef(refs, ownClass);
    const selectedClass = ownRef
      ? ownRef.className
      : (refs[0]?.className ?? ownClass);
    setRally2Modal({ entryId, selectedClass });
  };
  const onRally2ButtonClick = (entryId: string, currentlyRally2: boolean) => {
    if (currentlyRally2) {
      clearRally2ForEntry(entryId);
      return;
    }
    openRally2Modal(entryId);
  };
  const setMixNoviceForEntry = (entryId: string, next: boolean) => {
    applyTimingEntryUpdate((prev) =>
      prev.map((row) =>
        row.id === entryId ? { ...row, mixNovice: next } : row,
      ),
    );
  };
  const applyRally2FromModal = () => {
    if (!rally2Modal || !isRally2Timing || !selectedRallyTimingStage) return;
    const refs = listRally2ClassBestRefs(
      entries,
      selectedRallyTimingStage,
      rally2Modal.entryId,
    );
    const ref = findRally2ClassBestRef(refs, rally2Modal.selectedClass);
    if (!ref) {
      setFlash("No timed car in that class — pick another class.");
      return;
    }
    const clocks = durationMsToNotionalClocks(ref.notionalMs, timingFractionDigits);
    const stageId = selectedRallyTimingStage.id;
    const targetId = rally2Modal.entryId;
    applyTimingEntryUpdate((prev) =>
      prev.map((row) => {
        if (row.id !== targetId) return row;
        const blob = parseRallyStageTimingBlob(row.trialStartTime ?? "");
        const current = blob[stageId] ?? {};
        blob[stageId] = {
          startTime: clocks.startTime,
          finishTime: clocks.finishTime,
          penalty: current.penalty ?? "",
          penaltyNote: current.penaltyNote ?? "",
          rally2: true,
          ...(current.passes ? { passes: current.passes } : {}),
        };
        return {
          ...row,
          trialStartTime: JSON.stringify(blob),
          trialFinishTime: "",
          run1StartTime: "",
          run1FinishTime: "",
          run2StartTime: "",
          run2FinishTime: "",
          run3StartTime: "",
          run3FinishTime: "",
        };
      }),
    );
    setRally2Modal(null);
  };
  const parseTimeToMs = (value: string): number | null => {
    const raw = value.trim();
    if (!raw) return null;
    const m = raw.match(
      /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:[.,](\d{1,3}))?)?$/,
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
  };
  const formatDuration = (
    totalMs: number,
    fractionDigits: 2 | 3 = 2,
  ): string => {
    const msSafe = Math.max(0, totalMs);
    const h = Math.floor(msSafe / 3_600_000);
    const m = Math.floor((msSafe % 3_600_000) / 60_000);
    const s = Math.floor((msSafe % 60_000) / 1000);
    const frac =
      fractionDigits === 3
        ? Math.floor(msSafe % 1000)
        : Math.floor((msSafe % 1000) / 10);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(
      s,
    ).padStart(2, "0")}.${String(frac).padStart(fractionDigits, "0")}`;
  };
  const parsePenaltyToMs = (value: string): number => {
    const t = value.trim();
    if (!t) return 0;
    const m = t.match(/^(\d{1,3}):([0-5]?\d)$/);
    if (m) {
      const minutes = Number.parseInt(m[1] ?? "0", 10);
      const seconds = Number.parseInt(m[2] ?? "0", 10);
      if (!Number.isFinite(minutes) || !Number.isFinite(seconds)) return 0;
      return (minutes * 60 + seconds) * 1000;
    }
    const secOnly = Number.parseInt(t, 10);
    return Number.isFinite(secOnly) && secOnly >= 0 ? secOnly * 1000 : 0;
  };
  const computeTotalTime = (
    startValue: string,
    finishValue: string,
    penaltyValue = "",
    fractionDigits: 2 | 3 = 2,
  ): string => {
    const outcome = parseTimingOutcome(startValue, finishValue);
    const outcomeLabel = formatTimingOutcomeLabel(outcome);
    if (outcomeLabel) return outcomeLabel;
    const startMs = parseTimeToMs(startValue);
    const finishMs = parseTimeToMs(finishValue);
    if (startMs == null || finishMs == null) return "—";
    const diff = finishMs - startMs;
    if (diff < 0) return "—";
    return formatDuration(
      diff + parsePenaltyToMs(penaltyValue),
      fractionDigits,
    );
  };
  const setTimingOutcomeForEntry = (
    entryId: string,
    nextOutcome: "ret" | "dnf",
    currentOutcome: SpeedTimingOutcome,
    passIndex?: ShakedownPassIndex,
  ) => {
    const marker = nextOutcome === "ret" ? "RET" : "DNF";
    const clear = currentOutcome === nextOutcome;
    setEntries((prev) => {
      const next = prev.map((x) =>
        x.id === entryId
          ? updateEntryTimingValues(
              x,
              clear ? "" : marker,
              clear ? "" : marker,
              passIndex,
            )
          : x,
      );
      entriesRef.current = next;
      timingSaveGenRef.current += 1;
      return next;
    });
    queueTimingAutosave();
  };
  /** End of LEG RET — LEG Results only; does not change stage / After-SS / Final. */
  const setLegEndRetForEntry = (entryId: string, currentlyRet: boolean) => {
    if (selectedLegEndLeg == null) return;
    const leg = selectedLegEndLeg;
    setEntries((prev) => {
      const next = prev.map((x) =>
        x.id === entryId
          ? {
              ...x,
              trialStartTime: setRallyLegEndOutcomeOnBlob(
                x.trialStartTime ?? "",
                leg,
                currentlyRet ? null : "RET",
              ),
            }
          : x,
      );
      entriesRef.current = next;
      timingSaveGenRef.current += 1;
      return next;
    });
    queueTimingAutosave();
  };
  const formatClockFromMs = (totalMs: number): string => {
    const safeMs = ((totalMs % 86_400_000) + 86_400_000) % 86_400_000;
    const h = Math.floor(safeMs / 3_600_000);
    const m = Math.floor((safeMs % 3_600_000) / 60_000);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  };
  const openAssignStartTimesModal = () => {
    const sorted = entries
      .filter((e) => e.start !== false)
      .map((e) => e.startNumber)
      .sort((a, b) => a - b);
    const first = sorted[0] ?? 1;
    const last = sorted[sorted.length - 1] ?? first;
    setAssignStartRules([
      {
        id: crypto.randomUUID(),
        fromCar: String(first),
        toCar: String(last),
        firstTime: "10:00",
        intervalMin: "2",
      },
    ]);
    setShowAssignStartModal(true);
  };

  const addAssignStartRule = () => {
    setAssignStartRules((prev) => {
      const last = prev[prev.length - 1];
      return [
        ...prev,
        {
          id: crypto.randomUUID(),
          fromCar: last?.fromCar ?? "1",
          toCar: last?.toCar ?? last?.fromCar ?? "1",
          firstTime: last?.firstTime ?? "10:00",
          intervalMin: last?.intervalMin ?? "2",
        },
      ];
    });
  };

  const updateAssignStartRule = (
    id: string,
    patch: Partial<Omit<AssignStartTimeRule, "id">>,
  ) => {
    setAssignStartRules((prev) =>
      prev.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)),
    );
  };

  const removeAssignStartRule = (id: string) => {
    setAssignStartRules((prev) =>
      prev.length <= 1 ? prev : prev.filter((rule) => rule.id !== id),
    );
  };

  const applyBulkStartTimes = () => {
    if (meta.type !== "rally" || !selectedRallyTimingStage) return;
    if (assignStartRules.length === 0) {
      setFlash("Add at least one car range to assign.");
      return;
    }

    type ParsedRule = {
      startNo: number;
      endNo: number;
      baseMs: number;
      intervalMs: number;
    };
    const parsedRules: ParsedRule[] = [];
    for (let i = 0; i < assignStartRules.length; i += 1) {
      const rule = assignStartRules[i]!;
      const from = Number.parseInt(rule.fromCar, 10);
      const to = Number.parseInt(rule.toCar, 10);
      const interval = Number.parseInt(rule.intervalMin, 10);
      const baseMs = parseTimeToMs(rule.firstTime);
      if (
        Number.isNaN(from) ||
        Number.isNaN(to) ||
        Number.isNaN(interval) ||
        baseMs == null
      ) {
        setFlash(
          `Rule ${i + 1}: set a valid car range, first start time, and interval.`,
        );
        return;
      }
      parsedRules.push({
        startNo: Math.min(from, to),
        endNo: Math.max(from, to),
        baseMs,
        intervalMs: Math.max(0, interval) * 60_000,
      });
    }

    const touched = new Set<number>();
    setEntries((prev) => {
      const next = prev.map((row) => {
        // Apply rules in order; later rules override earlier for the same car.
        let scheduled: string | null = null;
        for (const rule of parsedRules) {
          if (row.startNumber < rule.startNo || row.startNumber > rule.endNo) {
            continue;
          }
          const offsetIndex = row.startNumber - rule.startNo;
          scheduled = formatClockFromMs(rule.baseMs + offsetIndex * rule.intervalMs);
        }
        if (scheduled == null) return row;
        touched.add(row.startNumber);
        const passIndex: ShakedownPassIndex | undefined = isShakedownTiming
          ? 1
          : undefined;
        const current = getTimingValuesForEntry(row, passIndex);
        return updateEntryTimingValues(
          row,
          scheduled,
          current.finishValue,
          passIndex,
        );
      });
      entriesRef.current = next;
      timingSaveGenRef.current += 1;
      return next;
    });
    setShowAssignStartModal(false);
    const ranges = parsedRules
      .map((r) => (r.startNo === r.endNo ? `#${r.startNo}` : `#${r.startNo}–#${r.endNo}`))
      .join(", ");
    setFlash(
      `Assigned start times (${touched.size} car${touched.size === 1 ? "" : "s"}: ${ranges}) on ${stageControlLabel(selectedRallyTimingStage, sortedStages)}.`,
    );
    queueTimingAutosave();
  };

  return (
    <div className="space-y-10">
      {pending ? (
        <div
          className="fixed inset-0 z-[70] flex items-start justify-center bg-black/20 pt-16 backdrop-blur-[1px] dark:bg-black/40"
          role="status"
          aria-live="polite"
          aria-busy="true"
        >
          <div className="flex items-center gap-3 rounded-xl border border-zinc-200 bg-white px-5 py-3 shadow-lg dark:border-zinc-700 dark:bg-zinc-900">
            <span
              className="inline-block h-5 w-5 animate-spin rounded-full border-2 border-zinc-900 border-r-transparent dark:border-zinc-100 dark:border-r-transparent"
              aria-hidden
            />
            <span className="text-sm font-medium text-zinc-900 dark:text-zinc-100">
              Saving… please wait
            </span>
          </div>
        </div>
      ) : null}
      {flash ? (
        <p className="text-sm text-green-700 dark:text-green-400">{flash}</p>
      ) : null}

      <section className="rounded-2xl border border-zinc-200 bg-white p-3 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => setActiveTab("details")}
            className={`rounded-lg px-3 py-1.5 text-sm ${
              activeTab === "details"
                ? "bg-red-700 font-medium text-white dark:bg-red-600"
                : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
            }`}
          >
            Event details
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("stages")}
            className={`rounded-lg px-3 py-1.5 text-sm ${
              activeTab === "stages"
                ? "bg-red-700 font-medium text-white dark:bg-red-600"
                : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
            }`}
          >
            Stages
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("entries")}
            className={`rounded-lg px-3 py-1.5 text-sm ${
              activeTab === "entries"
                ? "bg-red-700 font-medium text-white dark:bg-red-600"
                : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
            }`}
          >
            Entries
          </button>
          {meta.type === "rally" ? (
            <button
              type="button"
              onClick={() => setActiveTab("starting-order")}
              className={`rounded-lg px-3 py-1.5 text-sm ${
                activeTab === "starting-order"
                  ? "bg-red-700 font-medium text-white dark:bg-red-600"
                  : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
              }`}
            >
              Starting order
            </button>
          ) : null}
          {meta.type === "speed" || meta.type === "rally" ? (
            <button
              type="button"
              onClick={() => setActiveTab("timing")}
              className={`rounded-lg px-3 py-1.5 text-sm ${
                activeTab === "timing"
                  ? "bg-red-700 font-medium text-white dark:bg-red-600"
                  : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
              }`}
            >
              Stages Control
            </button>
          ) : null}
          {meta.type === "rally" ? (
            <button
              type="button"
              onClick={() => setActiveTab("penalties")}
              className={`rounded-lg px-3 py-1.5 text-sm ${
                activeTab === "penalties"
                  ? "bg-red-700 font-medium text-white dark:bg-red-600"
                  : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
              }`}
            >
              Penalties
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => setActiveTab("notice-board")}
            className={`rounded-lg px-3 py-1.5 text-sm ${
              activeTab === "notice-board"
                ? "bg-red-700 font-medium text-white dark:bg-red-600"
                : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
            }`}
          >
            Official Notice Board
          </button>
          <button
            type="button"
            onClick={() => setActiveTab("official-final")}
            className={`rounded-lg px-3 py-1.5 text-sm ${
              activeTab === "official-final"
                ? "bg-red-700 font-medium text-white dark:bg-red-600"
                : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
            }`}
          >
            Official Final Results
          </button>
          {dualSeriesEvent && meta.type === "rally" ? (
            <button
              type="button"
              onClick={() => setActiveTab("cyprus-championship")}
              className={`rounded-lg px-3 py-1.5 text-sm ${
                activeTab === "cyprus-championship"
                  ? "bg-red-700 font-medium text-white dark:bg-red-600"
                  : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
              }`}
            >
              Cyprus Rally Challenge
            </button>
          ) : null}
        </div>
      </section>

      {activeTab === "details" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
        <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
          Event details
        </h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-2">
          <div className="sm:col-span-2">
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Name
            </label>
            <input
              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={meta.name}
              onChange={(e) => setMeta((m) => ({ ...m, name: e.target.value }))}
            />
          </div>
          <div>
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Start date
            </label>
            <input
              type="date"
              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={meta.dateStart.slice(0, 10)}
              onChange={(e) =>
                setMeta((m) => ({ ...m, dateStart: e.target.value }))
              }
            />
          </div>
          <div>
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              End date
            </label>
            <input
              type="date"
              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={meta.dateEnd.slice(0, 10)}
              onChange={(e) =>
                setMeta((m) => ({ ...m, dateEnd: e.target.value }))
              }
            />
          </div>
          <div>
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Type
            </label>
            <select
              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={meta.type}
              onChange={(e) =>
                setMeta((m) => ({
                  ...m,
                  type: e.target.value as EventType,
                }))
              }
            >
              <option value="rally">Rally</option>
              <option value="speed">Speed</option>
            </select>
          </div>
          {meta.type === "speed" ? (
            <div>
              <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                Best Time scoring
              </label>
              <select
                className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                value={meta.speedBestMode}
                onChange={(e) => {
                  const next = (e.target.value === "best-2-of-3"
                    ? "best-2-of-3"
                    : "fastest-run") as SpeedBestMode;
                  setMeta((m) => ({ ...m, speedBestMode: next }));
                  if (next !== "best-2-of-3" && timingRun === "run3") {
                    setTimingRun("run2");
                  }
                }}
              >
                <option value="fastest-run">
                  Fastest of 1st / 2nd Run (Trial excluded)
                </option>
                <option value="best-2-of-3">
                  Best 2 of 3 (sum of two fastest of 1st/2nd/3rd)
                </option>
              </select>
              <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
                Trial never counts. Best 2 of 3 sums the two fastest of 1st /
                2nd / 3rd Run. Example: 1:50.11 + 1:48.24 (drops 1:52.20).
              </p>
            </div>
          ) : null}
          <div>
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Status
            </label>
            <select
              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={meta.status}
              onChange={(e) =>
                setMeta((m) => ({
                  ...m,
                  status: e.target.value as EventStatus,
                }))
              }
            >
              <option value="draft">Draft</option>
              <option value="upcoming">Upcoming</option>
              <option value="live">Live</option>
              <option value="completed">Completed</option>
            </select>
          </div>
          <div className="sm:col-span-2">
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Location
            </label>
            <input
              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={meta.location}
              onChange={(e) =>
                setMeta((m) => ({ ...m, location: e.target.value }))
              }
            />
          </div>
          <div className="sm:col-span-2">
            <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Officials
            </p>
            <div className="mt-2 grid gap-3 sm:grid-cols-2">
              <div>
                <label className="text-[11px] text-zinc-500">
                  Clerk of the Course
                </label>
                <input
                  className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  value={meta.clerkOfTheCourse}
                  onChange={(e) =>
                    setMeta((m) => ({
                      ...m,
                      clerkOfTheCourse: e.target.value,
                    }))
                  }
                  placeholder="Name"
                />
              </div>
              <div>
                <label className="text-[11px] text-zinc-500">
                  President of the Stewards
                </label>
                <input
                  className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  value={meta.steward1}
                  onChange={(e) =>
                    setMeta((m) => ({ ...m, steward1: e.target.value }))
                  }
                  placeholder="Name"
                />
              </div>
              <div>
                <label className="text-[11px] text-zinc-500">Steward</label>
                <input
                  className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  value={meta.steward2}
                  onChange={(e) =>
                    setMeta((m) => ({ ...m, steward2: e.target.value }))
                  }
                  placeholder="Name"
                />
              </div>
              <div>
                <label className="text-[11px] text-zinc-500">Steward</label>
                <input
                  className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  value={meta.steward3}
                  onChange={(e) =>
                    setMeta((m) => ({ ...m, steward3: e.target.value }))
                  }
                  placeholder="Name"
                />
              </div>
            </div>
            <p className="mt-1 text-[11px] text-zinc-500 dark:text-zinc-400">
              COC appears on stage / run / starting-order prints. Stewards appear
              only on Official Final Results (President + two Stewards).
            </p>
          </div>
          <div className="sm:col-span-2">
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Rally logo URL
            </label>
            <input
              type="url"
              className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={meta.logoUrl}
              onChange={(e) =>
                setMeta((m) => ({ ...m, logoUrl: e.target.value }))
              }
              placeholder="https://.../logo.png"
            />
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <label className="inline-flex cursor-pointer items-center rounded-lg border border-zinc-300 px-3 py-1.5 text-xs font-medium hover:bg-zinc-50 dark:border-zinc-600 dark:hover:bg-zinc-800">
                Upload from PC
                <input
                  type="file"
                  accept="image/*"
                  className="sr-only"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (file) void uploadLogoFile(file);
                    e.currentTarget.value = "";
                  }}
                />
              </label>
              {logoUploading ? (
                <span className="text-xs text-zinc-500">Uploading logo…</span>
              ) : null}
              {logoUploadError ? (
                <span className="text-xs text-red-600 dark:text-red-400">
                  {logoUploadError}
                </span>
              ) : null}
            </div>
            {meta.logoUrl.trim() ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={meta.logoUrl.trim()}
                alt="Rally logo preview"
                className="mt-3 h-auto max-h-40 w-auto max-w-[280px] rounded border border-zinc-200 bg-white p-1 object-contain dark:border-zinc-700"
                loading="lazy"
              />
            ) : null}
          </div>
        </div>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            onClick={saveMeta}
            disabled={pending}
            className="inline-flex items-center gap-2 rounded-lg bg-red-700 px-4 py-2 text-sm font-medium text-white hover:bg-red-800 disabled:opacity-50 dark:bg-red-600"
          >
            {pending ? (
              <span
                className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent"
                aria-hidden
              />
            ) : null}
            {pending ? "Saving…" : "Save details"}
          </button>
          <button
            type="button"
            onClick={confirmDelete}
            disabled={pending}
            className="rounded-lg border border-red-300 px-4 py-2 text-sm text-red-800 hover:bg-red-50 disabled:opacity-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/50"
          >
            Delete event
          </button>
        </div>
        </section>
      ) : null}

      {activeTab === "notice-board" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Official Notice Board
            </h2>
            <button
              type="button"
              onClick={saveMeta}
              disabled={pending}
              className="inline-flex items-center gap-2 rounded-lg bg-red-700 px-4 py-2 text-sm font-medium text-white hover:bg-red-800 disabled:opacity-50 dark:bg-red-600"
            >
              {pending ? (
                <span
                  className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent"
                  aria-hidden
                />
              ) : null}
              {pending ? "Saving…" : "Save notice board"}
            </button>
          </div>
          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            Upload PDF/DOC files or add links (Supplementary Regulations, Bulletins,
            Steward Decisions, Sportity, custom categories). For Sportity, paste the
            event URL and optional event password — the password is shown under the link
            on the public board. Use <strong>Edit</strong> on a row to change title,
            category, link, or password.
          </p>

          <div className="mt-5 grid gap-4 md:grid-cols-[1fr_auto]">
            <input
              className="rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              placeholder="New custom category (e.g. Competitor Briefing)"
              value={newCustomCategory}
              onChange={(e) => setNewCustomCategory(e.target.value)}
            />
            <button
              type="button"
              onClick={addOfficialNoticeCustomCategory}
              className="rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-600"
            >
              Add category
            </button>
          </div>
          {removableNoticeCategories.length > 0 ? (
            <div className="mt-3">
              <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                Custom categories
              </p>
              <ul className="mt-2 flex flex-wrap gap-2">
                {removableNoticeCategories.map((cat) => (
                  <li
                    key={cat}
                    className="inline-flex items-center gap-1 rounded-full border border-zinc-300 bg-zinc-50 pl-3 pr-1 py-1 text-sm text-zinc-800 dark:border-zinc-600 dark:bg-zinc-800 dark:text-zinc-100"
                  >
                    <span>{cat}</span>
                    <button
                      type="button"
                      onClick={() => removeOfficialNoticeCategory(cat)}
                      className="rounded-full px-2 py-0.5 text-xs text-red-700 hover:bg-red-100 dark:text-red-400 dark:hover:bg-red-950/50"
                      title={`Delete category "${cat}"`}
                      aria-label={`Delete category ${cat}`}
                    >
                      ✕
                    </button>
                  </li>
                ))}
              </ul>
              <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                Built-in categories cannot be deleted. Deleting a custom category moves its
                documents to Other.
              </p>
            </div>
          ) : null}

          <div className="mt-5 grid gap-3 md:grid-cols-2 lg:grid-cols-5">
            <input
              className="rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              placeholder="Document title (optional)"
              value={newDocTitle}
              onChange={(e) => setNewDocTitle(e.target.value)}
            />
            <select
              className="rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              value={newDocCategory}
              onChange={(e) => setNewDocCategory(e.target.value)}
            >
              {officialNoticeCategoryOptions.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
            <input
              type="url"
              className="rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              placeholder="https://... (Sportity / link)"
              value={newDocUrl}
              onChange={(e) => setNewDocUrl(e.target.value)}
            />
            <input
              type="text"
              className="rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              placeholder="Event password (optional)"
              value={newDocPassword}
              onChange={(e) => setNewDocPassword(e.target.value)}
              autoComplete="off"
              title="Shown under the link on the public Official Notice Board"
            />
            <label
              className={`inline-flex items-center justify-center rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium dark:border-zinc-600 ${
                editingNoticeDocId
                  ? "cursor-not-allowed opacity-50"
                  : "cursor-pointer hover:bg-zinc-50 dark:hover:bg-zinc-800"
              }`}
            >
              Upload document
              <input
                type="file"
                accept=".pdf,.doc,.docx,.txt,.rtf,.odt,.xlsx,.xls"
                className="sr-only"
                disabled={Boolean(editingNoticeDocId)}
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void uploadOfficialNoticeDocument(file);
                  e.currentTarget.value = "";
                }}
              />
            </label>
          </div>
          <div className="mt-3 flex flex-wrap gap-2">
            {editingNoticeDocId ? (
              <>
                <button
                  type="button"
                  onClick={updateOfficialNoticeLink}
                  className="rounded-lg bg-red-700 px-3 py-2 text-sm font-medium text-white hover:bg-red-800 dark:bg-red-600"
                >
                  Update entry
                </button>
                <button
                  type="button"
                  onClick={cancelEditOfficialNoticeDocument}
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-600"
                >
                  Cancel edit
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={addOfficialNoticeLink}
                className="rounded-lg border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-600"
              >
                Add link
              </button>
            )}
          </div>
          {editingNoticeDocId ? (
            <p className="mt-2 text-xs text-amber-700 dark:text-amber-400">
              Editing an existing entry — change the link (and title/category if needed),
              then click Update entry.
            </p>
          ) : null}
          {docUploading ? (
            <p className="mt-2 text-xs text-zinc-500">Uploading document…</p>
          ) : null}
          {docUploadError ? (
            <p className="mt-2 text-xs text-red-600 dark:text-red-400">{docUploadError}</p>
          ) : null}

          <div className="mt-6 overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                  <th className="pb-2 pr-2">Category</th>
                  <th className="pb-2 pr-2">Title</th>
                  <th className="pb-2 pr-2">File / Link</th>
                  <th className="pb-2 pr-2">Password</th>
                  <th className="pb-2 pr-2">Uploaded</th>
                  <th className="pb-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {meta.officialNoticeDocuments.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400"
                    >
                      No documents uploaded yet.
                    </td>
                  </tr>
                ) : (
                  [...meta.officialNoticeDocuments]
                    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt))
                    .map((doc) => (
                      <tr
                        key={doc.id}
                        className={`border-b border-zinc-100 dark:border-zinc-800 ${
                          editingNoticeDocId === doc.id
                            ? "bg-amber-50/80 dark:bg-amber-950/30"
                            : ""
                        }`}
                      >
                        <td className="py-2 pr-2">{doc.category}</td>
                        <td className="py-2 pr-2">{doc.title}</td>
                        <td className="py-2 pr-2">
                          <a
                            href={doc.url}
                            target="_blank"
                            rel="noreferrer"
                            className="break-all text-blue-700 hover:underline dark:text-blue-400"
                          >
                            {doc.fileName || doc.url}
                          </a>
                        </td>
                        <td className="py-2 pr-2 font-mono text-xs text-zinc-700 dark:text-zinc-200">
                          {(doc.password ?? "").trim() || "—"}
                        </td>
                        <td className="py-2 pr-2 text-xs text-zinc-500 dark:text-zinc-400">
                          {new Date(doc.uploadedAt).toLocaleString()}
                        </td>
                        <td className="py-2 text-right">
                          <div className="flex flex-wrap justify-end gap-1">
                            <button
                              type="button"
                              onClick={() => startEditOfficialNoticeDocument(doc)}
                              className="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => removeOfficialNoticeDocument(doc.id)}
                              className="rounded border border-red-300 px-2 py-1 text-xs text-red-700 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                            >
                              Remove
                            </button>
                          </div>
                        </td>
                      </tr>
                    ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      ) : null}

      {activeTab === "stages" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            Stages
          </h2>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={addStage}
              className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-600"
            >
              Add stage
            </button>
            <button
              type="button"
              onClick={saveStages}
              disabled={pending}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900"
            >
              {pending ? (
                <span
                  className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent dark:border-zinc-900 dark:border-r-transparent"
                  aria-hidden
                />
              ) : null}
              {pending ? "Saving…" : "Save stages"}
            </button>
          </div>
        </div>
        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
          <strong>Bar status</strong> drives the public Stage results strip:
          not started (yellow), live (green), completed (red), cancelled (black),
          stopped (blue). Cancelled stages add no times (LEG shows —, After SS
          matches the previous overall). ALGE can update this later via API.{" "}
          <strong>Leg</strong> groups stages on the public Itinerary (same number
          = same leg). Optional <strong>Shakedown</strong> /{" "}
          <strong>Qualify</strong> sit at the top of the itinerary and Stages
          Control, but do not count in rally results.
        </p>
        {meta.type === "rally" ? (
          <div className="mt-3 flex flex-wrap gap-4 rounded-lg border border-zinc-200 px-3 py-2 dark:border-zinc-700">
            <label className="inline-flex items-center gap-2 text-sm text-zinc-800 dark:text-zinc-100">
              <input
                type="checkbox"
                className="rounded border-zinc-300"
                checked={hasShakedown}
                onChange={(e) =>
                  setPreEventStageEnabled("shakedown", e.target.checked)
                }
              />
              Has Shakedown
            </label>
            <label className="inline-flex items-center gap-2 text-sm text-zinc-800 dark:text-zinc-100">
              <input
                type="checkbox"
                className="rounded border-zinc-300"
                checked={hasQualify}
                onChange={(e) =>
                  setPreEventStageEnabled("qualify", e.target.checked)
                }
              />
              Has Qualify stage
            </label>
          </div>
        ) : null}
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[1000px] text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                <th className="pb-2 pr-2">#</th>
                <th className="pb-2 pr-2">Type</th>
                <th className="pb-2 pr-2">Name</th>
                <th className="pb-2 pr-2 w-16">Leg</th>
                {meta.type === "rally" ? (
                  <th className="pb-2 pr-2">Distance (km)</th>
                ) : null}
                {meta.type === "rally" ? (
                  <th className="pb-2 pr-2">1st car start</th>
                ) : null}
                {meta.type === "rally" ? (
                  <th className="pb-2 pr-2">Bar status</th>
                ) : null}
                <th className="pb-2">Order</th>
                <th className="pb-2 w-28" />
              </tr>
            </thead>
            <tbody>
              {sortedStages.map((s) => {
                const competitiveNo = competitiveSsNumberById.get(s.id) ?? null;
                return (
                <tr
                  key={s.id}
                  className="border-b border-zinc-100 dark:border-zinc-800"
                >
                  <td className="py-2 pr-2 text-zinc-500">
                    {competitiveNo != null ? competitiveNo : "—"}
                  </td>
                  <td className="py-2 pr-2">
                    <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-zinc-700 dark:bg-zinc-800 dark:text-zinc-200">
                      {s.kind === "shakedown"
                        ? "Shakedown"
                        : s.kind === "qualify"
                          ? "Qualify"
                          : "SS"}
                    </span>
                  </td>
                  <td className="py-2 pr-2">
                    <input
                      className="w-full min-w-[8rem] rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                      value={s.name}
                      onChange={(e) =>
                        setStages((prev) =>
                          prev.map((x) =>
                            x.id === s.id ? { ...x, name: e.target.value } : x,
                          ),
                        )
                      }
                    />
                  </td>
                  <td className="py-2 pr-2">
                    {isPreEventStage(s) ? (
                      <span className="text-xs text-zinc-400" title="Pre-event">
                        —
                      </span>
                    ) : (
                      <input
                        type="number"
                        min={1}
                        step={1}
                        className="w-14 rounded border border-zinc-200 px-2 py-1 text-center dark:border-zinc-700 dark:bg-zinc-950"
                        value={s.leg}
                        onChange={(e) => {
                          const raw = e.target.value;
                          const n =
                            raw === ""
                              ? 1
                              : Math.max(
                                  1,
                                  Math.floor(Number.parseInt(raw, 10) || 1),
                                );
                          setStages((prev) =>
                            prev.map((x) =>
                              x.id === s.id ? { ...x, leg: n } : x,
                            ),
                          );
                        }}
                        title="Itinerary leg (1, 2, …)"
                        aria-label="Leg number"
                      />
                    )}
                  </td>
                  {meta.type === "rally" ? (
                    <td className="py-2 pr-2">
                      <input
                        type="number"
                        step="0.01"
                        className="w-24 rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={s.distanceKm ?? ""}
                        onChange={(e) => {
                          const v = e.target.value;
                          setStages((prev) =>
                            prev.map((x) =>
                              x.id === s.id
                                ? {
                                    ...x,
                                    distanceKm:
                                      v === "" ? null : Number.parseFloat(v),
                                  }
                                : x,
                            ),
                          );
                        }}
                      />
                    </td>
                  ) : null}
                  {meta.type === "rally" ? (
                    <td className="py-2 pr-2">
                      <input
                        type="time"
                        step={60}
                        className="w-[7.5rem] rounded border border-zinc-200 px-2 py-1 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                        value={s.firstCarStartTime ?? ""}
                        onChange={(e) => {
                          const v = e.target.value;
                          setStages((prev) =>
                            prev.map((x) =>
                              x.id === s.id
                                ? {
                                    ...x,
                                    firstCarStartTime: v === "" ? null : v,
                                  }
                                : x,
                            ),
                          );
                        }}
                        title="Time the first car starts this stage (local)"
                      />
                    </td>
                  ) : null}
                  {meta.type === "rally" ? (
                    <td className="py-2 pr-2">
                      <select
                        className="w-full min-w-[9rem] rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={s.progressStatus ?? "pending"}
                        onChange={(e) =>
                          setStages((prev) =>
                            prev.map((x) =>
                              x.id === s.id
                                ? {
                                    ...x,
                                    progressStatus: e.target
                                      .value as StageProgressStatus,
                                  }
                                : x,
                            ),
                          )
                        }
                      >
                        <option value="pending">Not started (yellow)</option>
                        <option value="live">Live (green)</option>
                        <option value="completed">Completed (red)</option>
                        <option value="cancelled">Cancelled (black)</option>
                        <option value="stopped">Stopped (blue)</option>
                      </select>
                    </td>
                  ) : null}
                  <td className="py-2 text-zinc-500">
                    {competitiveNo != null ? competitiveNo : "—"}
                  </td>
                  <td className="py-2">
                    <div className="flex gap-1">
                      <button
                        type="button"
                        className="rounded border border-zinc-200 px-2 py-0.5 text-xs dark:border-zinc-700 disabled:opacity-40"
                        onClick={() => moveStage(s.id, -1)}
                        disabled={isPreEventStage(s)}
                        title={
                          isPreEventStage(s)
                            ? "Shakedown / Qualify stay at the top"
                            : "Move up"
                        }
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="rounded border border-zinc-200 px-2 py-0.5 text-xs dark:border-zinc-700 disabled:opacity-40"
                        onClick={() => moveStage(s.id, 1)}
                        disabled={isPreEventStage(s)}
                        title={
                          isPreEventStage(s)
                            ? "Shakedown / Qualify stay at the top"
                            : "Move down"
                        }
                      >
                        ↓
                      </button>
                      {!isPreEventStage(s) ? (
                        <button
                          type="button"
                          className="rounded border border-red-200 px-2 py-0.5 text-xs text-red-800 dark:border-red-900 dark:text-red-400"
                          onClick={() => removeStage(s.id)}
                        >
                          ✕
                        </button>
                      ) : (
                        <span
                          className="px-1 text-[10px] uppercase tracking-wide text-zinc-400"
                          title="Turn off with Has Shakedown / Has Qualify above"
                        >
                          —
                        </span>
                      )}
                    </div>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>
          {sortedStages.length === 0 ? (
            <p className="mt-4 text-sm text-zinc-500">No stages yet.</p>
          ) : null}
        </div>
        </section>
      ) : null}

      {activeTab === "entries" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            Entries
          </h2>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={addEntry}
              className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-600"
            >
              Add crew
            </button>
            <button
              type="button"
              onClick={() => void downloadEntriesImportTemplate()}
              className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-50 dark:border-zinc-600 dark:hover:bg-zinc-800"
            >
              Download template
            </button>
            <label className="inline-flex cursor-pointer items-center rounded-lg border border-zinc-300 px-3 py-1.5 text-sm hover:bg-zinc-50 dark:border-zinc-600 dark:hover:bg-zinc-800">
              Import Excel
              <input
                type="file"
                accept=".xlsx,.xls,.csv"
                className="sr-only"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void importEntriesFromExcel(file);
                  e.currentTarget.value = "";
                }}
              />
            </label>
            <button
              type="button"
              onClick={saveEntries}
              disabled={pending}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900"
            >
              {pending ? (
                <span
                  className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent dark:border-zinc-900 dark:border-r-transparent"
                  aria-hidden
                />
              ) : null}
              {pending ? "Saving…" : "Save entries"}
            </button>
          </div>
        </div>
        <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
          Use <strong>Download template</strong> for the Excel import headers,
          then fill rows and use <strong>Import Excel</strong>.{" "}
          <strong>Drv / Co nationality</strong> are optional (2-letter ISO codes
          in Excel, e.g. CY). The public site shows the flag next to each name
          when set.
          {dualSeriesEvent ? (
            <>
              {" "}
              <strong>Series</strong> is MERC or NATIONAL (public results are
              filtered by series). <strong>CY NATIONAL</strong> Yes includes the
              crew in the admin-only Cyprus Rally Challenge final.
            </>
          ) : null}
        </p>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[900px] text-left text-sm">
            <thead>
              <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                <th className="pb-2 pr-2">#</th>
                <th className="pb-2 pr-2">Entrance</th>
                <th className="pb-2 pr-1" title="Optional — driver nationality">
                  Drv
                </th>
                <th className="pb-2 pr-1" title="Optional — co-driver nationality">
                  Co
                </th>
                <th className="pb-2 pr-2">Driver</th>
                <th className="pb-2 pr-2">Co-driver</th>
                <th className="pb-2 pr-2">Car</th>
                <th className="pb-2 pr-2">Class</th>
                {dualSeriesEvent ? (
                  <>
                    <th className="pb-2 pr-2">Series</th>
                    <th className="pb-2 pr-2">CY NATIONAL</th>
                  </>
                ) : null}
                <th className="pb-2 pr-2">Start</th>
                <th className="pb-2 w-12" />
              </tr>
            </thead>
            <tbody>
              {entries
                .slice()
                .sort((a, b) => a.startNumber - b.startNumber)
                .map((row) => (
                  <tr
                    key={row.id}
                    className="border-b border-zinc-100 dark:border-zinc-800"
                  >
                    <td className="py-2 pr-2">
                      <input
                        type="number"
                        className="w-14 rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={row.startNumber}
                        onChange={(e) => {
                          const n = Number.parseInt(e.target.value, 10);
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? {
                                    ...x,
                                    startNumber: Number.isNaN(n) ? 0 : n,
                                  }
                                : x,
                            ),
                          );
                        }}
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        className="w-24 rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={row.entrance}
                        onChange={(e) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? { ...x, entrance: e.target.value }
                                : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td className="py-2 pr-1 align-top">
                      <AdminCountrySelect
                        value={row.driverCountryCode}
                        onChange={(code) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? { ...x, driverCountryCode: code }
                                : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td className="py-2 pr-1 align-top">
                      <AdminCountrySelect
                        value={row.coDriverCountryCode}
                        onChange={(code) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? { ...x, coDriverCountryCode: code }
                                : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        className="w-full min-w-[6rem] rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={row.driver}
                        onChange={(e) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? { ...x, driver: e.target.value }
                                : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        className="w-full min-w-[6rem] rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={row.coDriver}
                        onChange={(e) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? { ...x, coDriver: e.target.value }
                                : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        className="w-full min-w-[6rem] rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={row.car}
                        onChange={(e) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id ? { ...x, car: e.target.value } : x,
                            ),
                          )
                        }
                      />
                    </td>
                    <td className="py-2 pr-2">
                      <input
                        className="w-20 rounded border border-zinc-200 px-2 py-1 dark:border-zinc-700 dark:bg-zinc-950"
                        value={row.class}
                        onChange={(e) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? { ...x, class: e.target.value }
                                : x,
                            ),
                          )
                        }
                      />
                    </td>
                    {dualSeriesEvent ? (
                      <>
                        <td className="py-2 pr-2">
                          <select
                            className="w-[6.5rem] rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                            value={entrySeries(row)}
                            onChange={(e) =>
                              setEntries((prev) =>
                                prev.map((x) =>
                                  x.id === row.id
                                    ? {
                                        ...x,
                                        series: normalizeRallySeries(
                                          e.target.value,
                                        ),
                                      }
                                    : x,
                                ),
                              )
                            }
                          >
                            <option value="merc">MERC</option>
                            <option value="national">NATIONAL</option>
                          </select>
                        </td>
                        <td className="py-2 pr-2">
                          <select
                            className="w-16 rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                            value={entryCyNational(row) ? "yes" : "no"}
                            onChange={(e) =>
                              setEntries((prev) =>
                                prev.map((x) =>
                                  x.id === row.id
                                    ? {
                                        ...x,
                                        cyNational: e.target.value === "yes",
                                      }
                                    : x,
                                ),
                              )
                            }
                          >
                            <option value="yes">Yes</option>
                            <option value="no">No</option>
                          </select>
                        </td>
                      </>
                    ) : null}
                    <td className="py-2 pr-2">
                      <select
                        className="w-16 rounded border border-zinc-200 px-2 py-1 text-xs dark:border-zinc-700 dark:bg-zinc-950"
                        value={row.start ? "yes" : "no"}
                        onChange={(e) =>
                          setEntries((prev) =>
                            prev.map((x) =>
                              x.id === row.id
                                ? { ...x, start: e.target.value === "yes" }
                                : x,
                            ),
                          )
                        }
                      >
                        <option value="yes">Yes</option>
                        <option value="no">No</option>
                      </select>
                    </td>
                    <td className="py-2">
                      <button
                        type="button"
                        className="text-xs text-red-700 dark:text-red-400"
                        onClick={() => removeEntry(row.id)}
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
          {entries.length === 0 ? (
            <p className="mt-4 text-sm text-zinc-500">No entries yet.</p>
          ) : null}
        </div>
        </section>
      ) : null}

      {meta.type === "rally" && activeTab === "starting-order" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Starting order
            </h2>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={loadStartingOrderFromEntries}
                className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm dark:border-zinc-600"
              >
                Load from entries
              </button>
              <button
                type="button"
                onClick={printCurrentStartingOrder}
                disabled={startingOrderRows.length === 0}
                className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-zinc-600"
              >
                Print PDF
              </button>
              <button
                type="button"
                onClick={exportCurrentStartingOrderExcel}
                disabled={startingOrderRows.length === 0}
                className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm disabled:opacity-50 dark:border-zinc-600"
              >
                Export Excel
              </button>
              <button
                type="button"
                onClick={saveStartingOrder}
                disabled={pending}
                className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900"
              >
                {pending ? (
                  <span
                    className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent dark:border-zinc-900 dark:border-r-transparent"
                    aria-hidden
                  />
                ) : null}
                {pending ? "Saving…" : "Save starting order"}
              </button>
            </div>
          </div>
          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            Load crews with <strong>Start = Yes</strong>, set first-car time and interval, then
            edit any car&apos;s start time manually when the gap differs (e.g. 4 min). Use{" "}
            <strong>Apply interval to all</strong> to clear manual edits and recalculate.
          </p>

          <div className="mt-4 flex flex-wrap gap-2">
            {startingOrderScopes.map((leg) => (
              <button
                key={leg}
                type="button"
                onClick={() => setStartingOrderLeg(leg)}
                className={`rounded-lg px-3 py-1.5 text-sm ${
                  startingOrderLeg === leg
                    ? "bg-red-700 font-medium text-white dark:bg-red-600"
                    : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
                }`}
              >
                {startingOrderScopeLabel(leg)}
              </button>
            ))}
          </div>

          <div className="mt-4 grid gap-3 sm:grid-cols-3">
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Who starts first
              <select
                className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                value={startingOrderRows[0]?.id ?? ""}
                disabled={startingOrderRows.length === 0}
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) setStartingOrderFirst(id);
                }}
              >
                {startingOrderRows.length === 0 ? (
                  <option value="">Load entries first</option>
                ) : (
                  startingOrderRows.map((row) => (
                    <option key={row.id} value={row.id}>
                      #{row.startNumber} {row.driver || "—"}
                      {row.coDriver ? ` / ${row.coDriver}` : ""}
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              First car start time
              <input
                type="time"
                step={60}
                className="mt-1 w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                value={currentLegStartingOrder.firstCarStartTime || "09:00"}
                onChange={(e) =>
                  patchCurrentLegStartingOrder({ firstCarStartTime: e.target.value })
                }
              />
            </label>
            <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
              Interval (minutes)
              <div className="mt-1 flex gap-2">
                <input
                  type="number"
                  min={0}
                  step={1}
                  className="w-full rounded-lg border border-zinc-200 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  value={currentLegStartingOrder.intervalMinutes}
                  onChange={(e) => {
                    const n = Number.parseInt(e.target.value, 10);
                    patchCurrentLegStartingOrder({
                      intervalMinutes: Number.isFinite(n) && n >= 0 ? n : 0,
                    });
                  }}
                />
                <button
                  type="button"
                  onClick={applyIntervalToAllStartTimes}
                  disabled={startingOrderRows.length === 0}
                  className="shrink-0 rounded-lg border border-zinc-300 px-3 py-2 text-xs font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                  title="Recalculate every start time from first car + interval (clears manual edits)"
                >
                  Apply to all
                </button>
              </div>
            </label>
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                  <th className="pb-2 pr-2">Pos</th>
                  <th className="pb-2 pr-2">#</th>
                  <th className="pb-2 pr-2">Driver</th>
                  <th className="pb-2 pr-2">Co-driver</th>
                  <th className="pb-2 pr-2">Car</th>
                  <th className="pb-2 pr-2 text-center">Class</th>
                  <th className="pb-2 pr-2 text-center">Start time</th>
                  <th className="pb-2 w-36" />
                </tr>
              </thead>
              <tbody>
                {startingOrderRows.map((row, index) => (
                  <tr
                    key={row.id}
                    className="border-b border-zinc-100 dark:border-zinc-800"
                  >
                    <td className="py-2 pr-2 font-mono text-zinc-700 dark:text-zinc-200">
                      {index + 1}
                    </td>
                    <td className="py-2 pr-2 font-mono text-zinc-900 dark:text-zinc-100">
                      {row.startNumber}
                    </td>
                    <td className="py-2 pr-2">{row.driver || "—"}</td>
                    <td className="py-2 pr-2">{row.coDriver || "—"}</td>
                    <td className="py-2 pr-2">{row.car || "—"}</td>
                    <td className="py-2 pr-2 text-center">{row.class || "—"}</td>
                    <td className="py-2 pr-2 text-center">
                      <input
                        type="time"
                        step={60}
                        className="mx-auto w-[7.5rem] rounded border border-zinc-200 px-2 py-1 text-center font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                        value={resolveStartingOrderTime(
                          currentLegStartingOrder,
                          row.id,
                          index,
                        )}
                        onChange={(e) =>
                          setManualStartingOrderTime(row.id, e.target.value)
                        }
                        title={
                          currentLegStartingOrder.startTimeByEntryId?.[row.id]
                            ? "Manual start time (saved with starting order)"
                            : "Auto from first car + interval — edit to override"
                        }
                      />
                    </td>
                    <td className="py-2">
                      <div className="flex flex-wrap gap-1">
                        <button
                          type="button"
                          className="rounded border border-zinc-300 px-2 py-0.5 text-xs dark:border-zinc-600"
                          onClick={() => moveStartingOrderEntry(row.id, -1)}
                          disabled={index === 0}
                          title="Move up"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          className="rounded border border-zinc-300 px-2 py-0.5 text-xs dark:border-zinc-600"
                          onClick={() => moveStartingOrderEntry(row.id, 1)}
                          disabled={index === startingOrderRows.length - 1}
                          title="Move down"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          className="rounded border border-zinc-300 px-2 py-0.5 text-xs dark:border-zinc-600"
                          onClick={() => setStartingOrderFirst(row.id)}
                          disabled={index === 0}
                          title="Start first"
                        >
                          1st
                        </button>
                        <button
                          type="button"
                          className="rounded border border-red-200 px-2 py-0.5 text-xs text-red-700 dark:border-red-900 dark:text-red-400"
                          onClick={() => removeFromStartingOrder(row.id)}
                        >
                          ✕
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {startingOrderRows.length === 0 ? (
              <p className="mt-4 text-sm text-zinc-500">
                No starting order yet. Click <strong>Load from entries</strong> to import
                crews with Start = Yes.
              </p>
            ) : null}
          </div>
        </section>
      ) : null}

      {(meta.type === "speed" || meta.type === "rally") && activeTab === "timing" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
              Stages Control
            </h2>
            <button
              type="button"
              onClick={saveTiming}
              disabled={pending}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900"
            >
              {pending ? (
                <span
                  className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent dark:border-zinc-900 dark:border-r-transparent"
                  aria-hidden
                />
              ) : null}
              {pending ? "Saving…" : "Save Times"}
            </button>
          </div>
          <div className="mt-4 flex flex-wrap gap-2">
            {meta.type === "speed" ? (
              <>
                <button
                  type="button"
                  onClick={() => setTimingRun("trial")}
                  className={`rounded-lg px-3 py-1.5 text-sm ${
                    timingRun === "trial"
                      ? "bg-red-700 font-medium text-white dark:bg-red-600"
                      : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
                  }`}
                >
                  {speedLabels.trial}
                </button>
                <button
                  type="button"
                  onClick={() => setTimingRun("run1")}
                  className={`rounded-lg px-3 py-1.5 text-sm ${
                    timingRun === "run1"
                      ? "bg-red-700 font-medium text-white dark:bg-red-600"
                      : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
                  }`}
                >
                  {speedLabels.run1}
                </button>
                <button
                  type="button"
                  onClick={() => setTimingRun("run2")}
                  className={`rounded-lg px-3 py-1.5 text-sm ${
                    timingRun === "run2"
                      ? "bg-red-700 font-medium text-white dark:bg-red-600"
                      : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
                  }`}
                >
                  {speedLabels.run2}
                </button>
                {speedBestMode === "best-2-of-3" ? (
                  <button
                    type="button"
                    onClick={() => setTimingRun("run3")}
                    className={`rounded-lg px-3 py-1.5 text-sm ${
                      timingRun === "run3"
                        ? "bg-red-700 font-medium text-white dark:bg-red-600"
                        : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
                    }`}
                  >
                    {speedLabels.run3}
                  </button>
                ) : null}
              </>
            ) : timingPickerItems.length > 0 ? (
              timingPickerItems.map((item) => {
                if (item.type === "legEnd") {
                  const id = legEndTimingId(item.leg);
                  const active = rallyTimingStageId === id;
                  return (
                    <button
                      key={id}
                      type="button"
                      onClick={() => setRallyTimingStageId(id)}
                      className={`rounded-lg px-3 py-1.5 text-sm ${
                        active
                          ? "bg-red-700 font-medium text-white dark:bg-red-600"
                          : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
                      }`}
                    >
                      End of LEG {item.leg}
                    </button>
                  );
                }
                const active =
                  !isLegEndTiming &&
                  (selectedRallyTimingStage?.id ?? "") === item.stage.id;
                return (
                  <button
                    key={item.stage.id}
                    type="button"
                    onClick={() => setRallyTimingStageId(item.stage.id)}
                    className={`rounded-lg px-3 py-1.5 text-sm ${
                      active
                        ? "bg-red-700 font-medium text-white dark:bg-red-600"
                        : "border border-zinc-300 text-zinc-700 dark:border-zinc-600 dark:text-zinc-200"
                    }`}
                  >
                    {stageControlLabel(item.stage, sortedStages)}
                  </button>
                );
              })
            ) : (
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                Add stages first to enter rally timings.
              </span>
            )}
          </div>
          {isShakedownTiming ? (
            <div className="mt-3 flex flex-wrap items-center gap-3 rounded-lg border border-zinc-200 bg-zinc-50 px-3 py-2 dark:border-zinc-700 dark:bg-zinc-950">
              <label className="text-xs font-semibold uppercase tracking-wide text-zinc-600 dark:text-zinc-300">
                Allowed passes
                <select
                  className="ml-2 rounded border border-zinc-300 bg-white px-2 py-1 text-sm font-medium normal-case tracking-normal text-zinc-900 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100"
                  value={String(shakedownTimingPassCount)}
                  onChange={(e) => {
                    const next = normalizeShakedownPassCount(e.target.value);
                    const stageId = selectedRallyTimingStage?.id;
                    if (!stageId) return;
                    const nextStages = stages.map((s) =>
                      s.id === stageId
                        ? { ...s, kind: "shakedown" as const, shakedownPassCount: next }
                        : s,
                    );
                    setFlash(null);
                    setStages(nextStages);
                    startTransition(async () => {
                      const res = await replaceStages(eventId, nextStages);
                      if (!res.ok) {
                        setFlash(`Save failed: ${res.error}`);
                        return;
                      }
                      setFlash(`Shakedown set to ${next} passes.`);
                      router.refresh();
                    });
                  }}
                >
                  <option value="2">2 passes</option>
                  <option value="3">3 passes</option>
                </select>
              </label>
              <span className="text-xs text-zinc-500 dark:text-zinc-400">
                Timing grid and public/print results use this count.
              </span>
            </div>
          ) : null}
          <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
            {isLegEndTiming ? (
              <>
                Mark <strong>RET</strong> for crews that retire after the last SS of
                LEG {selectedLegEndLeg} (e.g. in service). Applies to{" "}
                <strong>LEG Results</strong> and <strong>Official Final</strong> —
                stage times and After SS stay unchanged. Only crews with{" "}
                <strong>Start = Yes</strong> appear here.
              </>
            ) : (
              <>
                Enter start and finish times for each starter on{" "}
                {meta.type === "speed"
                  ? timingRunLabel
                  : selectedRallyTimingStage
                    ? `${stageControlLabel(selectedRallyTimingStage, sortedStages)} (${selectedRallyTimingStage.name})`
                    : "the selected stage"}
                . Only crews with <strong>Start = Yes</strong> appear here. Timing
                values are stored with entries.
                {meta.type === "rally" ? (
                  <>
                    {" "}
                    Shakedown / Qualify times are stored for display but do not count
                    in rally results.
                  </>
                ) : null}
              </>
            )}
          </p>
          {meta.type === "speed" ? (
            <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-300">
              {timingRunLabel} import gate:{" "}
              <strong className="capitalize">{timingRunStatus}</strong>
              {timingRunStatus === "live"
                ? " — ALGE stream triggers apply to this run."
                : " — ALGE triggers off; enter times manually (set Live below for ALGE)."}
            </p>
          ) : null}
          {meta.type === "rally" && selectedRallyTimingStage ? (
            <p className="mt-2 text-xs text-zinc-600 dark:text-zinc-300">
              Stage status:{" "}
              <strong className="capitalize">
                {selectedRallyTimingStage.progressStatus}
              </strong>
              {selectedRallyTimingStage.progressStatus === "cancelled"
                ? " — Cancelled stages do not count; results show — and After SS matches the previous overall."
                : selectedRallyTimingStage.progressStatus === "live"
                  ? " — ALGE triggers apply; change on the Stages tab if needed."
                  : " — ALGE triggers off; enter times manually (set Live on the Stages tab for ALGE)."}
            </p>
          ) : null}
          {meta.type === "rally" && selectedRallyTimingStage ? (
            <div className="mt-3">
              <button
                type="button"
                onClick={openAssignStartTimesModal}
                className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                Assign start times
              </button>
            </div>
          ) : null}
          {!isLegEndTiming ? (
          <>
            {meta.type === "speed" ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                  Import status
                </label>
                <select
                  className="rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  value={timingRunStatus}
                  onChange={(e) =>
                    setMeta((m) => ({
                      ...m,
                      speedRunImportStatus: {
                        ...m.speedRunImportStatus,
                        [timingRun]: e.target.value as SpeedRunImportStatus,
                      },
                    }))
                  }
                >
                  <option value="scheduled">Scheduled</option>
                  <option value="live">Live</option>
                  <option value="completed">Completed</option>
                </select>
                <span className="text-xs text-zinc-500 dark:text-zinc-400">
                  Live: ALGE stream can apply times. Scheduled or Completed: use manual
                  fields only; triggers are ignored. Same Start/Finish Device ID is OK —
                  use Start Channel vs Finish Channel (usually 0 and 1). Reconnect after
                  changing devices.
                </span>
              </div>
            ) : (
              <p className="mt-3 text-xs text-zinc-500 dark:text-zinc-400">
                ALGE triggers apply only when the selected stage&apos;s status is{" "}
                <strong>Live</strong> (set on the Stages tab). If the stage is{" "}
                <strong>Completed</strong> or <strong>pending</strong>, enter times
                manually; stream triggers are ignored. Unless{" "}
                <strong>Auto car number from GPS</strong> is on, ALGE{" "}
                <strong>MANUAL</strong> keypad bibs are applied (missing type is
                accepted too) — <strong>SEQUENTIAL</strong> auto-bibs are
                ignored. Finish device IDs are saved per stage so multiple Live
                stages can use different finish devices at the same time.
              </p>
            )}
            {meta.type === "speed" ? (
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <div>
                  <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                    Start Device ID
                  </label>
                  <input
                    className="mt-1 w-36 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                    value={algeStartDeviceId}
                    onChange={(e) => setAlgeStartDeviceId(e.target.value)}
                    placeholder="190801013"
                  />
                </div>
                <div>
                  <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                    Start Channel
                  </label>
                  <input
                    className="mt-1 w-20 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                    value={algeStartChannelId}
                    onChange={(e) => setAlgeStartChannelId(e.target.value)}
                    placeholder="0"
                  />
                </div>
              </div>
            ) : selectedRallyTimingStage ? (
              <div className="mt-3 rounded border border-zinc-200 p-3 dark:border-zinc-700">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                    ALGE start / finish for{" "}
                    {stageControlLabel(selectedRallyTimingStage, sortedStages)}
                  </p>
                  <div className="flex items-center gap-2">
                    <span
                      className={`text-[11px] font-medium ${
                        rallyStageAlgeConfigDirty
                          ? "text-amber-600 dark:text-amber-400"
                          : "text-zinc-400 dark:text-zinc-500"
                      }`}
                    >
                      {rallyStageAlgeConfigDirty ? "Unsaved changes" : "Saved"}
                    </span>
                    <button
                      type="button"
                      onClick={saveMeta}
                      disabled={pending || !rallyStageAlgeConfigDirty}
                      className="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    >
                      Save devices
                    </button>
                  </div>
                </div>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      Start Device ID
                    </label>
                    <input
                      className="mt-1 w-36 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={selectedRallyStageAlgeConfig.startDeviceId}
                      onChange={(e) =>
                        updateRallyStageAlgeConfig(selectedRallyTimingStage.id, {
                          startDeviceId: e.target.value,
                        })
                      }
                      placeholder="250440048"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      Start Channel
                    </label>
                    <input
                      className="mt-1 w-20 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={selectedRallyStageAlgeConfig.startChannelId}
                      onChange={(e) =>
                        updateRallyStageAlgeConfig(selectedRallyTimingStage.id, {
                          startChannelId: e.target.value,
                        })
                      }
                      placeholder="0"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      Finish Device ID
                    </label>
                    <input
                      className="mt-1 w-36 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={selectedRallyStageAlgeConfig.finishDeviceId}
                      onChange={(e) =>
                        updateRallyStageAlgeConfig(selectedRallyTimingStage.id, {
                          finishDeviceId: e.target.value,
                        })
                      }
                      placeholder="250440049"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      Finish Channel
                    </label>
                    <input
                      className="mt-1 w-20 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={selectedRallyStageAlgeConfig.finishChannelId}
                      onChange={(e) =>
                        updateRallyStageAlgeConfig(selectedRallyTimingStage.id, {
                          finishChannelId: e.target.value,
                        })
                      }
                      placeholder="1"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      GPS section ID
                    </label>
                    <input
                      className="mt-1 w-56 rounded border border-zinc-200 px-2 py-1 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={selectedRallyStageAlgeConfig.gpsSectionId}
                      onChange={(e) =>
                        updateRallyStageAlgeConfig(selectedRallyTimingStage.id, {
                          gpsSectionId: e.target.value,
                        })
                      }
                      placeholder="uuid of stage line in GPS app"
                    />
                  </div>
                </div>
                <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                  Save devices before connecting the stream so start and finish
                  clocks are kept if you reload the page. Start triggers
                  (SS, Shakedown, Qualify) are rounded to the nearest minute
                  (e.g. 11:16:59.36 → 11:17:00.00, 11:18:01.06 → 11:18:00.00).
                  Finish times stay exact (thousandths on Shakedown / Qualify).
                  GPS section ID is the stage path id from Rally GPS (for auto
                  bib when Auto car number from GPS is on).
                </p>
              </div>
            ) : null}
            <div className="mt-3 rounded border border-zinc-200 p-3 dark:border-zinc-700">
              <label className="flex cursor-pointer items-start gap-2 text-sm text-zinc-800 dark:text-zinc-100">
                <input
                  type="checkbox"
                  className="mt-1"
                  checked={meta.gpsAlgeAutoBib === true}
                  onChange={(e) =>
                    setMeta((m) => ({
                      ...m,
                      gpsAlgeAutoBib: e.target.checked,
                    }))
                  }
                />
                <span>
                  <span className="font-medium">Auto car number from GPS (500m)</span>
                  <span className="mt-0.5 block text-xs text-zinc-500 dark:text-zinc-400">
                    When on, ALGE bib is ignored. The nearest tracked car within
                    500m of this stage&apos;s Start or Finish (GPS map) gets the
                    time. Requires GPS server URL + GPS section ID per stage.
                    Save with Save devices / Event details.
                  </span>
                </span>
              </label>
              <div className="mt-2">
                <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                  GPS server URL
                </label>
                <input
                  className="mt-1 w-full max-w-xl rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                  value={meta.gpsServerUrl}
                  onChange={(e) =>
                    setMeta((m) => ({
                      ...m,
                      gpsServerUrl: e.target.value,
                    }))
                  }
                  placeholder="https://your-gps.vercel.app"
                  disabled={!meta.gpsAlgeAutoBib}
                />
              </div>
            </div>
            {meta.type === "rally" ? (
              <div className="mt-3 rounded border border-zinc-200 p-3 dark:border-zinc-700">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                  Configured devices
                </p>
                {sortedStages.filter((s) => {
                  const cfg = meta.rallyStageAlgeConfig[s.id];
                  return Boolean(
                    cfg?.startDeviceId?.trim() || cfg?.finishDeviceId?.trim(),
                  );
                }).length === 0 ? (
                  <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                    No SS has a start or finish device set. Pick an SS above, set
                    Device IDs and click Save devices.
                  </p>
                ) : (
                  <ul className="mt-2 divide-y divide-zinc-200 text-sm dark:divide-zinc-700">
                    {sortedStages
                      .filter((s) => {
                        const cfg = meta.rallyStageAlgeConfig[s.id];
                        return Boolean(
                          cfg?.startDeviceId?.trim() ||
                            cfg?.finishDeviceId?.trim(),
                        );
                      })
                      .map((s) => {
                        const cfg = meta.rallyStageAlgeConfig[s.id]!;
                        const liveBadge =
                          s.progressStatus === "live" ? (
                            <span className="rounded bg-green-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-green-800 dark:bg-green-900 dark:text-green-300">
                              Live
                            </span>
                          ) : (
                            <span className="rounded bg-zinc-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-zinc-600 dark:bg-zinc-800 dark:text-zinc-300">
                              {s.progressStatus}
                            </span>
                          );
                        return (
                          <li
                            key={s.id}
                            className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                          >
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-medium">
                                {stageControlLabel(s, sortedStages)}
                              </span>
                              {liveBadge}
                              {cfg.startDeviceId.trim() ? (
                                <span className="text-xs text-zinc-600 dark:text-zinc-300">
                                  Start{" "}
                                  <span className="font-mono text-zinc-700 dark:text-zinc-200">
                                    {cfg.startDeviceId}
                                  </span>{" "}
                                  <span className="text-zinc-500">
                                    ch {cfg.startChannelId || "0"}
                                  </span>
                                </span>
                              ) : null}
                              {cfg.finishDeviceId.trim() ? (
                                <span className="text-xs text-zinc-600 dark:text-zinc-300">
                                  Finish{" "}
                                  <span className="font-mono text-zinc-700 dark:text-zinc-200">
                                    {cfg.finishDeviceId}
                                  </span>{" "}
                                  <span className="text-zinc-500">
                                    ch {cfg.finishChannelId || "1"}
                                  </span>
                                </span>
                              ) : null}
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => setRallyTimingStageId(s.id)}
                                className="rounded border border-zinc-300 px-2 py-0.5 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                              >
                                Edit
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  updateRallyStageAlgeConfig(s.id, {
                                    startDeviceId: "",
                                    finishDeviceId: "",
                                  })
                                }
                                className="rounded border border-red-300 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-900/30"
                              >
                                Remove
                              </button>
                            </div>
                          </li>
                        );
                      })}
                  </ul>
                )}
                <p className="mt-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                  Connect stream subscribes to every start and finish device listed
                  here. Triggers are accepted only when the SS is Live.
                </p>
              </div>
            ) : null}
            {meta.type === "speed" ? (
              <div className="mt-3 flex flex-wrap items-end gap-2">
                <div>
                  <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                    Finish Device ID
                  </label>
                  <input
                    className="mt-1 w-36 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                    value={algeFinishDeviceId}
                    onChange={(e) => setAlgeFinishDeviceId(e.target.value)}
                    placeholder="190801013"
                  />
                </div>
                <div>
                  <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                    Finish Channel
                  </label>
                  <input
                    className="mt-1 w-20 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                    value={algeFinishChannelId}
                    onChange={(e) => setAlgeFinishChannelId(e.target.value)}
                    placeholder="1"
                  />
                </div>
              </div>
            ) : null}
            <div className="mt-3 rounded border border-zinc-200 p-3 dark:border-zinc-700">
                <p className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                  Live trigger stream (STOMP/SockJS)
                </p>
                <div className="mt-2 flex flex-wrap items-end gap-2">
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      Endpoint
                    </label>
                    <input
                      className="mt-1 w-80 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={algeWsEndpoint}
                      onChange={(e) => setAlgeWsEndpoint(e.target.value)}
                      placeholder="https://www.alge-results.com/devices"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      Topic (optional)
                    </label>
                    <input
                      className="mt-1 w-80 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={algeWsTopic}
                      onChange={(e) => setAlgeWsTopic(e.target.value)}
                      placeholder="/topic/device/190801013/trigger"
                    />
                  </div>
                  <div>
                    <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                      Token (optional)
                    </label>
                    <input
                      className="mt-1 w-72 rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                      value={algeWsToken}
                      onChange={(e) => setAlgeWsToken(e.target.value)}
                      placeholder="authorization token"
                    />
                  </div>
                  {!streamConnected ? (
                    <button
                      type="button"
                      onClick={connectStompStream}
                      disabled={pending}
                      className="rounded-lg border border-green-300 px-3 py-1.5 text-sm text-green-700 dark:border-green-700 dark:text-green-400"
                    >
                      Connect stream
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={disconnectStompStream}
                      className="rounded-lg border border-red-300 px-3 py-1.5 text-sm text-red-700 dark:border-red-800 dark:text-red-400"
                    >
                      Disconnect stream
                    </button>
                  )}
                </div>
                <p className="mt-2 text-xs text-zinc-500 dark:text-zinc-400">
                  Status: {streamInfo}
                </p>
                {streamLastPayload ? (
                  <pre className="mt-2 max-h-32 overflow-auto rounded bg-zinc-50 p-2 text-[11px] text-zinc-700 dark:bg-zinc-950 dark:text-zinc-300">
                    {streamLastPayload}
                  </pre>
                ) : null}
            </div>
          </>
          ) : null}
          {isLegEndTiming ? (
            <>
              <div className="mt-4 space-y-3 sm:hidden">
                {timingEntries.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-zinc-300 p-4 text-center text-sm text-zinc-500 dark:border-zinc-600 dark:text-zinc-400">
                    No starters. Mark crews as Start = Yes in Entries.
                  </p>
                ) : null}
                {timingEntries.map((row) => {
                  const isRet =
                    getRallyLegEndOutcome(row, selectedLegEndLeg!) === "RET";
                  return (
                    <div
                      key={`mobile-leg-end-${selectedLegEndLeg}-${row.id}`}
                      className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-700"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <p className="font-mono text-sm text-zinc-600 dark:text-zinc-300">
                            #{row.startNumber}
                          </p>
                          <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-100">
                            {row.driver || "—"}
                          </p>
                          <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                            {row.coDriver || "—"}
                          </p>
                        </div>
                        <button
                          type="button"
                          onClick={() => setLegEndRetForEntry(row.id, isRet)}
                          className={`rounded border px-3 py-2 text-sm font-medium ${
                            isRet
                              ? "border-green-600 bg-green-600 text-white dark:border-green-500 dark:bg-green-500"
                              : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                          }`}
                        >
                          RET
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
              <div className="mt-4 hidden overflow-x-auto sm:block">
                <table className="w-full min-w-[420px] text-left text-sm">
                  <thead>
                    <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                      <th className="pb-2 pr-2 w-14">#</th>
                      <th className="pb-2 pr-2">Crew</th>
                      <th className="pb-2 pr-2 w-28">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {timingEntries.length === 0 ? (
                      <tr>
                        <td
                          colSpan={3}
                          className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400"
                        >
                          No starters. Mark crews as Start = Yes in Entries.
                        </td>
                      </tr>
                    ) : null}
                    {timingEntries.map((row) => {
                      const isRet =
                        getRallyLegEndOutcome(row, selectedLegEndLeg!) ===
                        "RET";
                      return (
                        <tr
                          key={`leg-end-${selectedLegEndLeg}-${row.id}`}
                          className="border-b border-zinc-100 dark:border-zinc-800"
                        >
                          <td className="py-2 pr-2 font-mono text-zinc-600 dark:text-zinc-300">
                            {row.startNumber}
                          </td>
                          <td className="py-2 pr-2">
                            <div className="min-w-0">
                              <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-100">
                                {row.driver || "—"}
                              </p>
                              <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                                {row.coDriver || "—"}
                              </p>
                            </div>
                          </td>
                          <td className="py-2 pr-2">
                            <button
                              type="button"
                              onClick={() =>
                                setLegEndRetForEntry(row.id, isRet)
                              }
                              className={`rounded border px-2 py-1 text-xs font-medium ${
                                isRet
                                  ? "border-green-600 bg-green-600 text-white dark:border-green-500 dark:bg-green-500"
                                  : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                              }`}
                            >
                              RET
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          ) : (
          <>
          <div className="mt-4 space-y-3 sm:hidden">
            {timingEntries.length === 0 ? (
              <p className="rounded-lg border border-dashed border-zinc-300 p-4 text-center text-sm text-zinc-500 dark:border-zinc-600 dark:text-zinc-400">
                No starters to time. Mark crews as Start = Yes in Entries.
              </p>
            ) : null}
            {timingEntries.flatMap((row) => {
              const passIndexes: Array<ShakedownPassIndex | undefined> =
                isShakedownTiming ? shakedownTimingPassIndexes : [undefined];
              return passIndexes.map((passIndex) => {
                const { startValue, finishValue, penaltyValue, rally2 } =
                  getTimingValuesForEntry(row, passIndex);
                const outcome = parseTimingOutcome(startValue, finishValue);
                return (
                  <div
                    key={`mobile-${timingRun}-${row.id}-p${passIndex ?? 0}`}
                    className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-700"
                  >
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-mono text-sm text-zinc-600 dark:text-zinc-300">
                          #{row.startNumber}
                          {passIndex != null ? (
                            <span className="ml-2 text-xs font-sans font-semibold uppercase tracking-wide text-zinc-500">
                              Pass {passIndex}
                            </span>
                          ) : null}
                        </p>
                        <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-100">
                          {row.driver || "—"}
                        </p>
                        <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                          {row.coDriver || "—"}
                        </p>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-2">
                      <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                        Start
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?([.,]\d{1,3})?$"
                          placeholder={timingClockPlaceholder}
                          className="mt-1 w-full rounded border border-zinc-200 px-2 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                          value={startValue}
                          onChange={(e) =>
                            applyTimingEntryUpdate((prev) =>
                              prev.map((x) =>
                                x.id === row.id
                                  ? updateEntryTimingValues(
                                      x,
                                      e.target.value.trim(),
                                      getTimingValuesForEntry(x, passIndex)
                                        .finishValue,
                                      passIndex,
                                    )
                                  : x,
                              ),
                            )
                          }
                          title={timingClockTitle}
                        />
                      </label>
                      <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                        Finish
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?([.,]\d{1,3})?$"
                          placeholder={timingClockPlaceholder}
                          className="mt-1 w-full rounded border border-zinc-200 px-2 py-2 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                          value={finishValue}
                          onChange={(e) =>
                            applyTimingEntryUpdate((prev) =>
                              prev.map((x) =>
                                x.id === row.id
                                  ? updateEntryTimingValues(
                                      x,
                                      getTimingValuesForEntry(x, passIndex)
                                        .startValue,
                                      e.target.value.trim(),
                                      passIndex,
                                    )
                                  : x,
                              ),
                            )
                          }
                          title={timingClockTitle}
                        />
                      </label>
                    </div>
                    <p className="mt-2 font-mono text-sm text-zinc-700 dark:text-zinc-200">
                      Total:{" "}
                      {computeTotalTime(
                        startValue,
                        finishValue,
                        isShakedownTiming ? "" : penaltyValue,
                        timingFractionDigits,
                      )}
                    </p>
                    <div className="mt-2 flex gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setTimingOutcomeForEntry(
                            row.id,
                            "dnf",
                            outcome,
                            passIndex,
                          )
                        }
                        className={`rounded border px-3 py-2 text-sm font-medium ${
                          outcome === "dnf"
                            ? "border-green-600 bg-green-600 text-white dark:border-green-500 dark:bg-green-500"
                            : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                        }`}
                      >
                        DNF
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setTimingOutcomeForEntry(
                            row.id,
                            "ret",
                            outcome,
                            passIndex,
                          )
                        }
                        className={`rounded border px-3 py-2 text-sm font-medium ${
                          outcome === "ret"
                            ? "border-green-600 bg-green-600 text-white dark:border-green-500 dark:bg-green-500"
                            : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                        }`}
                      >
                        RET
                      </button>
                      {isRally2Timing ? (
                        <button
                          type="button"
                          onClick={() => onRally2ButtonClick(row.id, rally2)}
                          className={`rounded border px-3 py-2 text-sm font-medium ${
                            rally2
                              ? "border-amber-600 bg-amber-600 text-white dark:border-amber-500 dark:bg-amber-500"
                              : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                          }`}
                          title="Assign Rally2 notional time (class best + 10 min)"
                        >
                          Rally2
                        </button>
                      ) : null}
                      {meta.type === "rally" && !isShakedownTiming ? (
                        <button
                          type="button"
                          onClick={() =>
                            setMixNoviceForEntry(
                              row.id,
                              !entryMixNovice(row),
                            )
                          }
                          className={`rounded border px-3 py-2 text-sm font-medium ${
                            entryMixNovice(row)
                              ? "border-sky-600 bg-sky-600 text-white dark:border-sky-500 dark:bg-sky-500"
                              : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                          }`}
                          title="Mix/Novice: hide from LEG 1 results; show on LEG 2+"
                        >
                          Mix/Novice
                        </button>
                      ) : null}
                    </div>
                    {meta.type === "rally" && !isShakedownTiming ? (
                      <div className="mt-2 grid grid-cols-1 gap-2">
                        <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                          Penalty
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="^\\d{1,3}:[0-5]\\d$"
                            placeholder="mm:ss"
                            title="Penalty format: mm:ss"
                            className="mt-1 w-full rounded border border-zinc-200 px-2 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                            value={penaltyValue}
                            onChange={(e) =>
                              applyTimingEntryUpdate((prev) =>
                                prev.map((x) =>
                                  x.id === row.id
                                    ? updateEntryTimingPenaltyValues(
                                        x,
                                        normalizePenaltyInput(e.target.value),
                                        getTimingValuesForEntry(x)
                                          .penaltyNoteValue,
                                      )
                                    : x,
                                ),
                              )
                            }
                          />
                        </label>
                      </div>
                    ) : null}
                  </div>
                );
              });
            })}
          </div>
          <div className="mt-4 hidden overflow-x-auto sm:block">
            <table className="w-full min-w-[560px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                  <th className="pb-2 pr-2 w-14">#</th>
                  <th className="pb-2 pr-2">
                    {meta.type === "rally" ? "Crew" : "Driver"}
                  </th>
                  {isShakedownTiming ? (
                    <th className="pb-2 pr-2 w-16">Pass</th>
                  ) : null}
                  <th className="pb-2 pr-2 w-28">Start</th>
                  <th className="pb-2 pr-2 w-44">Finish</th>
                  <th className="pb-2 pr-2 w-36">Total time</th>
                  <th className="pb-2 pr-2 w-28">Status</th>
                  {meta.type === "rally" && !isShakedownTiming ? (
                    <th className="pb-2 pr-2 w-24">Penalty</th>
                  ) : null}
                </tr>
              </thead>
              <tbody>
                {timingEntries.length === 0 ? (
                  <tr>
                    <td
                      colSpan={meta.type === "rally" ? 7 : 6}
                      className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400"
                    >
                      No starters to time. Mark crews as Start = Yes in Entries.
                    </td>
                  </tr>
                ) : null}
                {timingEntries.flatMap((row) => {
                  const passIndexes: Array<ShakedownPassIndex | undefined> =
                    isShakedownTiming
                      ? shakedownTimingPassIndexes
                      : [undefined];
                  return passIndexes.map((passIndex) => {
                    const { startValue, finishValue, penaltyValue, rally2 } =
                      getTimingValuesForEntry(row, passIndex);
                    const outcome = parseTimingOutcome(startValue, finishValue);
                    return (
                      <tr
                        key={`${timingRun}-${row.id}-p${passIndex ?? 0}`}
                        className="border-b border-zinc-100 dark:border-zinc-800"
                      >
                        <td className="py-2 pr-2 font-mono text-zinc-600 dark:text-zinc-300">
                          {row.startNumber}
                        </td>
                        <td className="py-2 pr-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-zinc-800 dark:text-zinc-100">
                              {row.driver || "—"}
                            </p>
                            <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                              {row.coDriver || "—"}
                            </p>
                          </div>
                        </td>
                        {isShakedownTiming ? (
                          <td className="py-2 pr-2 text-xs font-semibold uppercase tracking-wide text-zinc-500">
                            Pass {passIndex}
                          </td>
                        ) : null}
                        <td className="py-2 pr-2">
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?([.,]\d{1,3})?$"
                            placeholder={timingClockPlaceholder}
                            className="w-28 rounded border border-zinc-200 px-2 py-1 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                            value={startValue}
                            onChange={(e) =>
                              applyTimingEntryUpdate((prev) =>
                                prev.map((x) =>
                                  x.id === row.id
                                    ? updateEntryTimingValues(
                                        x,
                                        e.target.value.trim(),
                                        getTimingValuesForEntry(x, passIndex)
                                          .finishValue,
                                        passIndex,
                                      )
                                    : x,
                                ),
                              )
                            }
                            title={timingClockTitle}
                          />
                        </td>
                        <td className="py-2 pr-2">
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?([.,]\d{1,3})?$"
                            placeholder={timingClockPlaceholder}
                            className="w-44 rounded border border-zinc-200 px-2 py-1 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                            value={finishValue}
                            onChange={(e) =>
                              applyTimingEntryUpdate((prev) =>
                                prev.map((x) =>
                                  x.id === row.id
                                    ? updateEntryTimingValues(
                                        x,
                                        getTimingValuesForEntry(x, passIndex)
                                          .startValue,
                                        e.target.value.trim(),
                                        passIndex,
                                      )
                                    : x,
                                ),
                              )
                            }
                            title={timingClockTitle}
                          />
                        </td>
                        <td className="py-2 pr-2 font-mono text-zinc-700 dark:text-zinc-200">
                          {computeTotalTime(
                            startValue,
                            finishValue,
                            isShakedownTiming ? "" : penaltyValue,
                            timingFractionDigits,
                          )}
                        </td>
                        <td className="py-2 pr-2">
                          <div className="flex flex-wrap gap-1">
                            <button
                              type="button"
                              onClick={() =>
                                setTimingOutcomeForEntry(
                                  row.id,
                                  "dnf",
                                  outcome,
                                  passIndex,
                                )
                              }
                              className={`rounded border px-2 py-1 text-xs font-medium ${
                                outcome === "dnf"
                                  ? "border-green-600 bg-green-600 text-white dark:border-green-500 dark:bg-green-500"
                                  : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                              }`}
                            >
                              DNF
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setTimingOutcomeForEntry(
                                  row.id,
                                  "ret",
                                  outcome,
                                  passIndex,
                                )
                              }
                              className={`rounded border px-2 py-1 text-xs font-medium ${
                                outcome === "ret"
                                  ? "border-green-600 bg-green-600 text-white dark:border-green-500 dark:bg-green-500"
                                  : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                              }`}
                            >
                              RET
                            </button>
                            {isRally2Timing ? (
                              <button
                                type="button"
                                onClick={() =>
                                  onRally2ButtonClick(row.id, rally2)
                                }
                                className={`rounded border px-2 py-1 text-xs font-medium ${
                                  rally2
                                    ? "border-amber-600 bg-amber-600 text-white dark:border-amber-500 dark:bg-amber-500"
                                    : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                                }`}
                                title="Assign Rally2 notional time (class best + 10 min)"
                              >
                                Rally2
                              </button>
                            ) : null}
                            {meta.type === "rally" && !isShakedownTiming ? (
                              <button
                                type="button"
                                onClick={() =>
                                  setMixNoviceForEntry(
                                    row.id,
                                    !entryMixNovice(row),
                                  )
                                }
                                className={`rounded border px-2 py-1 text-xs font-medium ${
                                  entryMixNovice(row)
                                    ? "border-sky-600 bg-sky-600 text-white dark:border-sky-500 dark:bg-sky-500"
                                    : "border-zinc-300 text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                                }`}
                                title="Mix/Novice: hide from LEG 1 results; show on LEG 2+"
                              >
                                Mix/Novice
                              </button>
                            ) : null}
                          </div>
                        </td>
                        {meta.type === "rally" && !isShakedownTiming ? (
                          <td className="py-2 pr-2">
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="^\\d{1,3}:[0-5]\\d$"
                              placeholder="mm:ss"
                              title="Penalty format: mm:ss"
                              className="w-full rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                              value={penaltyValue}
                              onChange={(e) =>
                                applyTimingEntryUpdate((prev) =>
                                  prev.map((x) =>
                                    x.id === row.id
                                      ? updateEntryTimingPenaltyValues(
                                          x,
                                          normalizePenaltyInput(e.target.value),
                                          getTimingValuesForEntry(x)
                                            .penaltyNoteValue,
                                        )
                                      : x,
                                  ),
                                )
                              }
                            />
                          </td>
                        ) : null}
                      </tr>
                    );
                  });
                })}
              </tbody>
            </table>
          </div>
          </>
          )}
          {meta.type === "rally" &&
          rally2Modal &&
          selectedRallyTimingStage &&
          isRally2Timing
            ? (() => {
                const target = entries.find((e) => e.id === rally2Modal.entryId);
                const refs = listRally2ClassBestRefs(
                  entries,
                  selectedRallyTimingStage,
                  rally2Modal.entryId,
                );
                const classOptions = [
                  ...new Set(
                    [
                      ...(target?.class ? [target.class.trim()] : []),
                      ...refs.map((r) => r.className),
                      ...entries
                        .filter((e) => e.start !== false && e.id !== rally2Modal.entryId)
                        .map((e) => (e.class ?? "").trim())
                        .filter(Boolean),
                    ].filter(Boolean),
                  ),
                ].sort((a, b) =>
                  a.localeCompare(b, undefined, { sensitivity: "base" }),
                );
                const selectedRef: Rally2ClassBestRef | null =
                  findRally2ClassBestRef(refs, rally2Modal.selectedClass);
                return (
                  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
                    <div className="w-full max-w-md rounded-xl border border-zinc-200 bg-white p-4 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                      <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                        Confirm Rally2 time
                      </h3>
                      <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                        Car #{target?.startNumber ?? "—"}
                        {target?.driver ? ` · ${target.driver}` : ""} — class
                        best + 10:00 for this stage.
                      </p>
                      <label className="mt-3 block text-xs font-medium uppercase tracking-wide text-zinc-500">
                        Reference class
                        <select
                          className="mt-1 w-full rounded border border-zinc-200 px-2 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                          value={rally2Modal.selectedClass}
                          onChange={(e) =>
                            setRally2Modal((prev) =>
                              prev
                                ? { ...prev, selectedClass: e.target.value }
                                : prev,
                            )
                          }
                        >
                          {classOptions.length === 0 ? (
                            <option value="">No classes available</option>
                          ) : (
                            classOptions.map((cls) => {
                              const hasRef = !!findRally2ClassBestRef(refs, cls);
                              return (
                                <option key={cls} value={cls}>
                                  {cls}
                                  {hasRef ? "" : " (no times)"}
                                </option>
                              );
                            })
                          )}
                        </select>
                      </label>
                      {selectedRef ? (
                        <dl className="mt-3 space-y-1.5 rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-sm dark:border-zinc-700 dark:bg-zinc-950">
                          <div className="flex justify-between gap-3">
                            <dt className="text-zinc-500">Fastest in class</dt>
                            <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                              #{selectedRef.startNumber}
                              {selectedRef.driver
                                ? ` ${selectedRef.driver}`
                                : ""}
                            </dd>
                          </div>
                          <div className="flex justify-between gap-3">
                            <dt className="text-zinc-500">Best time</dt>
                            <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                              {formatDurationMs(
                                selectedRef.durationMs,
                                timingFractionDigits,
                              )}
                            </dd>
                          </div>
                          <div className="flex justify-between gap-3">
                            <dt className="text-zinc-500">Added</dt>
                            <dd className="font-mono text-zinc-900 dark:text-zinc-100">
                              {formatDurationMs(
                                RALLY2_NOTIONAL_ADDITION_MS,
                                timingFractionDigits,
                              )}
                            </dd>
                          </div>
                          <div className="flex justify-between gap-3 border-t border-zinc-200 pt-1.5 dark:border-zinc-700">
                            <dt className="font-medium text-zinc-700 dark:text-zinc-200">
                              Rally2 total
                            </dt>
                            <dd className="font-mono font-semibold text-zinc-900 dark:text-zinc-100">
                              {formatDurationMs(
                                selectedRef.notionalMs,
                                timingFractionDigits,
                              )}
                            </dd>
                          </div>
                        </dl>
                      ) : (
                        <p className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
                          No finished times in this class. Select another class
                          that has a timed car.
                        </p>
                      )}
                      <div className="mt-4 flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setRally2Modal(null)}
                          className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={!selectedRef}
                          onClick={applyRally2FromModal}
                          className="rounded-lg bg-amber-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-amber-500 dark:hover:bg-amber-600"
                        >
                          Confirm
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })()
            : null}
          {meta.type === "rally" && showAssignStartModal ? (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
              <div className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl border border-zinc-200 bg-white p-4 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
                <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                  Assign start times
                </h3>
                <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                  Add one or more ranges (e.g. car 5 alone, then car 4 alone). Later
                  rules override earlier ones if cars overlap.
                </p>
                <div className="mt-3 space-y-3">
                  {assignStartRules.map((rule, index) => (
                    <div
                      key={rule.id}
                      className="rounded-lg border border-zinc-200 p-3 dark:border-zinc-700"
                    >
                      <div className="mb-2 flex items-center justify-between gap-2">
                        <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500">
                          Entry {index + 1}
                        </p>
                        {assignStartRules.length > 1 ? (
                          <button
                            type="button"
                            onClick={() => removeAssignStartRule(rule.id)}
                            className="rounded border border-red-200 px-2 py-0.5 text-xs text-red-700 hover:bg-red-50 dark:border-red-900 dark:text-red-400 dark:hover:bg-red-950/40"
                          >
                            Remove
                          </button>
                        ) : null}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                          From car
                          <input
                            type="number"
                            min={1}
                            className="mt-1 w-full rounded border border-zinc-200 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                            value={rule.fromCar}
                            onChange={(e) =>
                              updateAssignStartRule(rule.id, {
                                fromCar: e.target.value,
                              })
                            }
                          />
                        </label>
                        <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                          To car
                          <input
                            type="number"
                            min={1}
                            className="mt-1 w-full rounded border border-zinc-200 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                            value={rule.toCar}
                            onChange={(e) =>
                              updateAssignStartRule(rule.id, {
                                toCar: e.target.value,
                              })
                            }
                          />
                        </label>
                      </div>
                      <div className="mt-2 grid grid-cols-2 gap-2">
                        <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                          Car {rule.fromCar || "1"} start
                          <input
                            type="time"
                            step={60}
                            className="mt-1 w-full rounded border border-zinc-200 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                            value={rule.firstTime}
                            onChange={(e) =>
                              updateAssignStartRule(rule.id, {
                                firstTime: e.target.value,
                              })
                            }
                          />
                        </label>
                        <label className="text-xs font-medium uppercase tracking-wide text-zinc-500">
                          Interval (min)
                          <input
                            type="number"
                            min={0}
                            className="mt-1 w-full rounded border border-zinc-200 px-2 py-1.5 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                            value={rule.intervalMin}
                            onChange={(e) =>
                              updateAssignStartRule(rule.id, {
                                intervalMin: e.target.value,
                              })
                            }
                          />
                        </label>
                      </div>
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={addAssignStartRule}
                  className="mt-3 rounded-lg border border-zinc-300 px-3 py-1.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  + Add entry
                </button>
                <div className="mt-4 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAssignStartModal(false)}
                    className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm text-zinc-700 hover:bg-zinc-50 dark:border-zinc-700 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={applyBulkStartTimes}
                    className="rounded-lg bg-red-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-800 dark:bg-red-600"
                  >
                    Apply all
                  </button>
                </div>
              </div>
            </div>
          ) : null}
          <div className="mt-6 flex flex-wrap items-center gap-2 border-t border-zinc-200 pt-4 dark:border-zinc-700">
            <span className="mr-1 text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              Print
            </span>
            {meta.type === "rally" ? (
              <>
                {selectedRallyTimingStage &&
                isCompetitiveStage(selectedRallyTimingStage) &&
                competitiveStages(stages).findIndex(
                  (s) => s.id === selectedRallyTimingStage.id,
                ) >= 1 ? (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        printSelectedRallyStage("ss", selectedRallyTimingStage)
                      }
                      className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                    >
                      Print SS PDF
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        printSelectedRallyStage(
                          "overall",
                          selectedRallyTimingStage,
                        )
                      }
                      className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                    >
                      Print Overall PDF
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={!selectedRallyTimingStage}
                    onClick={() => {
                      if (!selectedRallyTimingStage) return;
                      printSelectedRallyStage("ss", selectedRallyTimingStage);
                    }}
                    className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                  >
                    Print PDF
                  </button>
                )}
                {rallyPrintLegs.map(({ leg, stagesInLeg }) => (
                  <button
                    key={`print-leg-${leg}`}
                    type="button"
                    onClick={() => printRallyLeg(leg, stagesInLeg)}
                    className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                  >
                    Print LEG{leg} PDF
                  </button>
                ))}
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => printSpeedRun(timingRun, timingRunLabel)}
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Print {timingRunLabel} PDF
                </button>
                <button
                  type="button"
                  onClick={() => printSpeedRun("best", speedLabels.best)}
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Print {speedLabels.best} PDF
                </button>
              </>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-center justify-end gap-3 border-t border-zinc-200 pt-4 dark:border-zinc-700">
            {meta.type === "rally" ? (
              <div className="mr-auto flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={!selectedRallyTimingStage}
                  onClick={() => {
                    if (!selectedRallyTimingStage) return;
                    void exportRallyStageExcel(
                      meta.name || "event",
                      entries,
                      selectedRallyTimingStage,
                      sortedStages,
                    );
                  }}
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Export SS Excel
                </button>
                <button
                  type="button"
                  disabled={!selectedRallyTimingStage}
                  onClick={() => {
                    if (!selectedRallyTimingStage) return;
                    const upTo = [...stages]
                      .sort((a, b) => a.order - b.order)
                      .filter((s) => s.order <= selectedRallyTimingStage.order);
                    void exportRallyAfterSsExcel(meta.name || "event", entries, upTo);
                  }}
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Export After SS Excel
                </button>
                {(() => {
                  const legs = [
                    ...new Set(
                      stages
                        .map((s) => s.leg)
                        .filter((n) => Number.isFinite(n) && n >= 1),
                    ),
                  ].sort((a, b) => a - b);
                  return legs.map((leg) => {
                    const stagesInLeg = competitiveStagesForLegResults(
                      stages,
                      leg,
                    );
                    return (
                      <button
                        key={`excel-leg-${leg}`}
                        type="button"
                        disabled={stagesInLeg.length === 0}
                        onClick={() =>
                          void exportRallyLegExcel(
                            meta.name || "event",
                            entries,
                            stagesInLeg,
                            leg,
                            sortedStages,
                          )
                        }
                        className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                      >
                        Export LEG{leg} Excel
                      </button>
                    );
                  });
                })()}
                <button
                  type="button"
                  onClick={() =>
                    void exportRallyFinalExcel(
                      meta.name || "event",
                      entries,
                      competitiveStages(stages),
                    )
                  }
                  className="rounded-lg border border-zinc-300 px-3 py-2 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Export Final Excel
                </button>
              </div>
            ) : null}
            <button
              type="button"
              onClick={saveTiming}
              disabled={pending}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900"
            >
              {pending ? (
                <span
                  className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent dark:border-zinc-900 dark:border-r-transparent"
                  aria-hidden
                />
              ) : null}
              {pending ? "Saving…" : "Save Times"}
            </button>
          </div>
        </section>
      ) : null}
      {meta.type === "rally" && activeTab === "penalties" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Penalties
              </h2>
              <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                Event penalties (not jump starts). Choose After SS where each
                applies — included in that After SS / later totals and Final
                Results. Not shown on individual SS stage results. Same car can
                have multiple lines.
              </p>
            </div>
            <button
              type="button"
              onClick={savePenalties}
              disabled={pending}
              className="inline-flex items-center gap-2 rounded-lg bg-zinc-900 px-3 py-1.5 text-sm font-medium text-white disabled:opacity-60 dark:bg-zinc-100 dark:text-zinc-900"
            >
              {pending ? (
                <span
                  className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white border-r-transparent dark:border-zinc-900 dark:border-r-transparent"
                  aria-hidden
                />
              ) : null}
              {pending ? "Saving…" : "Save penalties"}
            </button>
          </div>
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[720px] text-left text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
                  <th className="pb-2 pr-2 w-24">Car Number</th>
                  <th className="pb-2 pr-2 w-24">Penalty</th>
                  <th className="pb-2 pr-2 w-36">Applies After</th>
                  <th className="pb-2 pr-2">Reason</th>
                  <th className="pb-2 w-20 text-right"> </th>
                </tr>
              </thead>
              <tbody>
                {penaltyLines.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="py-8 text-center text-sm text-zinc-500 dark:text-zinc-400"
                    >
                      No penalties yet. Click &quot;Add penalty&quot; to create a line.
                    </td>
                  </tr>
                ) : (
                  penaltyLines.map((line) => (
                    <tr
                      key={line.id}
                      className="border-b border-zinc-100 dark:border-zinc-800"
                    >
                      <td className="py-2 pr-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          placeholder="#"
                          className="w-full rounded border border-zinc-200 px-2 py-1 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                          value={line.carNumber}
                          onChange={(e) =>
                            setPenaltyLines((prev) =>
                              prev.map((x) =>
                                x.id === line.id
                                  ? {
                                      ...x,
                                      carNumber: e.target.value.replace(/[^\d]/g, ""),
                                    }
                                  : x,
                              ),
                            )
                          }
                        />
                      </td>
                      <td className="py-2 pr-2">
                        <input
                          type="text"
                          inputMode="numeric"
                          pattern="^\\d{1,3}:[0-5]\\d$"
                          placeholder="mm:ss"
                          title="Penalty format: mm:ss"
                          className="w-full rounded border border-zinc-200 px-2 py-1 font-mono text-sm dark:border-zinc-700 dark:bg-zinc-950"
                          value={line.penalty}
                          onChange={(e) =>
                            setPenaltyLines((prev) =>
                              prev.map((x) =>
                                x.id === line.id
                                  ? {
                                      ...x,
                                      penalty: normalizePenaltyInput(e.target.value),
                                    }
                                  : x,
                              ),
                            )
                          }
                        />
                      </td>
                      <td className="py-2 pr-2">
                        <select
                          className="w-full rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                          value={line.afterStageOrder}
                          onChange={(e) =>
                            setPenaltyLines((prev) =>
                              prev.map((x) =>
                                x.id === line.id
                                  ? {
                                      ...x,
                                      afterStageOrder: Number.parseInt(
                                        e.target.value,
                                        10,
                                      ),
                                    }
                                  : x,
                              ),
                            )
                          }
                        >
                          {competitiveStages(stages).length === 0 ? (
                            <option value={1}>No stages yet</option>
                          ) : (
                            competitiveStages(stages).map((st) => (
                              <option key={st.id} value={st.order}>
                                After {stageControlLabel(st, stages)}
                                {st.name ? ` — ${st.name}` : ""}
                              </option>
                            ))
                          )}
                        </select>
                      </td>
                      <td className="py-2 pr-2">
                        <input
                          type="text"
                          placeholder="Reason"
                          className="w-full rounded border border-zinc-200 px-2 py-1 text-sm dark:border-zinc-700 dark:bg-zinc-950"
                          value={line.note}
                          onChange={(e) =>
                            setPenaltyLines((prev) =>
                              prev.map((x) =>
                                x.id === line.id
                                  ? { ...x, note: e.target.value }
                                  : x,
                              ),
                            )
                          }
                        />
                      </td>
                      <td className="py-2 text-right">
                        <button
                          type="button"
                          onClick={() =>
                            setPenaltyLines((prev) =>
                              prev.filter((x) => x.id !== line.id),
                            )
                          }
                          className="rounded border border-zinc-300 px-2 py-1 text-xs text-zinc-700 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-200 dark:hover:bg-zinc-800"
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          <div className="mt-3">
            <button
              type="button"
              onClick={() => {
                const defaultOrder =
                  competitiveStages(stages)[0]?.order ?? 1;
                setPenaltyLines((prev) => [
                  ...prev,
                  {
                    id: newPenaltyLineId(),
                    carNumber: "",
                    penalty: "",
                    note: "",
                    afterStageOrder: defaultOrder,
                  },
                ]);
              }}
              className="rounded-lg border border-zinc-300 px-3 py-1.5 text-sm font-medium text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:text-zinc-100 dark:hover:bg-zinc-800"
            >
              Add penalty
            </button>
          </div>
        </section>
      ) : null}

      {activeTab === "official-final" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            Official Final Results
          </h2>
          <p className="mt-2 max-w-2xl text-sm text-zinc-600 dark:text-zinc-400">
            Hidden from the public website until stewards publish. Use Print
            PDF here anytime; the public Official Final Results tab only
            appears when published.
          </p>
          <div className="mt-5 flex flex-wrap items-center gap-3">
            <span
              className={`rounded-full px-3 py-1 text-xs font-semibold uppercase tracking-wide ${
                meta.finalResultsPublished
                  ? "bg-green-100 text-green-800 dark:bg-green-900/40 dark:text-green-300"
                  : "bg-zinc-100 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
              }`}
            >
              {meta.finalResultsPublished
                ? "Published on website"
                : "Hidden from website"}
            </span>
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                const next = !meta.finalResultsPublished;
                setMeta((m) => ({ ...m, finalResultsPublished: next }));
                setFlash(null);
                startTransition(async () => {
                  const { payload, removedInlineDocs } = sanitizeMetaForSave({
                    ...meta,
                    finalResultsPublished: next,
                  });
                  const res = await updateEventMeta(eventId, payload);
                  if (!res.ok) {
                    setMeta((m) => ({
                      ...m,
                      finalResultsPublished: !next,
                    }));
                    setFlash(`Save failed: ${res.error}`);
                    return;
                  }
                  if (removedInlineDocs > 0) setMeta(payload);
                  setFlash(
                    next
                      ? "Official Final Results published on the website."
                      : "Official Final Results hidden from the website.",
                  );
                  router.refresh();
                });
              }}
              className={`rounded-lg px-4 py-2 text-sm font-semibold text-white ${
                meta.finalResultsPublished
                  ? "bg-zinc-700 hover:bg-zinc-800 dark:bg-zinc-600 dark:hover:bg-zinc-500"
                  : "bg-green-700 hover:bg-green-800 dark:bg-green-600 dark:hover:bg-green-500"
              }`}
            >
              {meta.finalResultsPublished
                ? "Hide from website"
                : "Publish on website"}
            </button>
            {meta.type === "rally" ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    const competitive = competitiveStages(stages);
                    if (competitive.length === 0) {
                      setFlash(
                        "Add competitive stages before printing final results.",
                      );
                      return;
                    }
                    void printOfficialFinalResultsPdf({
                      eventName: meta.name || "Event",
                      logoUrl: meta.logoUrl ?? "",
                      entries: entries.filter((e) => e.start !== false),
                      stages: competitive,
                      officials: {
                        clerkOfTheCourse: meta.clerkOfTheCourse,
                        steward1: meta.steward1,
                        steward2: meta.steward2,
                        steward3: meta.steward3,
                      },
                    });
                  }}
                  className="rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-semibold text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Print PDF
                </button>
                <button
                  type="button"
                  onClick={() => {
                    void exportRallyFinalExcel(
                      meta.name || "Event",
                      entries.filter((e) => e.start !== false),
                      competitiveStages(stages),
                    );
                  }}
                  className="rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-semibold text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-800"
                >
                  Export Excel
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={() => {
                  void printSpeedFinalResultsPdf({
                    eventName: meta.name || "Event",
                    logoUrl: meta.logoUrl ?? "",
                    // Includes Start = No crews (listed as NON STARTER).
                    entries,
                    speedBestMode,
                    officials: {
                      clerkOfTheCourse: meta.clerkOfTheCourse,
                      steward1: meta.steward1,
                      steward2: meta.steward2,
                      steward3: meta.steward3,
                    },
                  });
                }}
                className="rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-semibold text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-800"
              >
                Print PDF
              </button>
            )}
          </div>
        </section>
      ) : null}

      {dualSeriesEvent &&
      meta.type === "rally" &&
      activeTab === "cyprus-championship" ? (
        <section className="rounded-2xl border border-zinc-200 bg-white p-6 dark:border-zinc-800 dark:bg-zinc-900">
          <h2 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            Cyprus Rally Challenge — per-leg results
          </h2>
          <p className="mt-2 max-w-3xl text-sm text-zinc-600 dark:text-zinc-400">
            Admin-only. Each leg is treated as a{" "}
            <strong>separate rally</strong> (own SS times + penalties for that
            leg only). Crews with <strong>CY NATIONAL = Yes</strong> and Start =
            Yes. Not shown on the public website.
          </p>
          {cyprusChampionshipPreview.legs.length === 0 ? (
            <p className="mt-5 p-6 text-center text-sm text-zinc-500">
              {cyprusChampionshipPreview.emptyMessage}
            </p>
          ) : (
            <div className="mt-5 space-y-8">
              {cyprusChampionshipPreview.legs.map((legBlock) => {
                const stagesInLeg =
                  competitiveStagesByLeg(stages).find(
                    (x) => x.leg === legBlock.leg,
                  )?.stages ?? [];
                return (
                  <div
                    key={legBlock.leg}
                    className="rounded-lg border border-zinc-200 p-4 dark:border-zinc-700"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                          LEG {legBlock.leg}
                          {legBlock.stageLabels
                            ? ` (${legBlock.stageLabels})`
                            : ""}
                        </h3>
                        <p className="mt-0.5 text-xs text-zinc-500">
                          Standalone classification for this leg only.
                        </p>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            const cyprusEntries = filterEntriesForLegVisibility(
                              filterEntriesCyNational(
                                entries.filter((e) => e.start !== false),
                              ),
                              legBlock.leg,
                            );
                            if (stagesInLeg.length === 0) {
                              setFlash(
                                `No competitive stages on LEG ${legBlock.leg}.`,
                              );
                              return;
                            }
                            if (cyprusEntries.length === 0) {
                              setFlash(
                                "No crews marked CY NATIONAL = Yes. Set the flag on Entries first.",
                              );
                              return;
                            }
                            void printOfficialFinalResultsPdf({
                              eventName: meta.name || "Event",
                              logoUrl: meta.logoUrl ?? "",
                              entries: cyprusEntries,
                              stages: stagesInLeg,
                              sheetTitle: `Cyprus Rally Challenge — LEG ${legBlock.leg} Results`,
                              dualSeries: false,
                              eventPenaltyMode: "in-stages-only",
                              officials: {
                                clerkOfTheCourse: meta.clerkOfTheCourse,
                                steward1: meta.steward1,
                                steward2: meta.steward2,
                                steward3: meta.steward3,
                              },
                            });
                          }}
                          className="rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm font-semibold text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-800"
                        >
                          Print LEG {legBlock.leg} PDF
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            void exportRallyFinalExcel(
                              `${meta.name || "Event"}-Cyprus-Rally-Challenge-LEG${legBlock.leg}`,
                              filterEntriesForLegVisibility(
                                filterEntriesCyNational(
                                  entries.filter((e) => e.start !== false),
                                ),
                                legBlock.leg,
                              ),
                              stagesInLeg,
                              {
                                sheetName: `CRC LEG${legBlock.leg}`,
                                eventPenaltyMode: "in-stages-only",
                              },
                            );
                          }}
                          className="rounded-lg border border-zinc-300 bg-white px-3 py-1.5 text-sm font-semibold text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-800"
                        >
                          Export LEG {legBlock.leg} Excel
                        </button>
                      </div>
                    </div>
                    <div className="mt-4 overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-700">
                      {legBlock.rows.length === 0 ? (
                        <p className="p-4 text-center text-sm text-zinc-500">
                          No classified results for this leg yet.
                        </p>
                      ) : (
                        <table className="w-full min-w-[720px] text-left text-sm">
                          <thead>
                            <tr className="border-b border-zinc-200 bg-zinc-50 text-xs uppercase text-zinc-500 dark:border-zinc-700 dark:bg-zinc-950">
                              {cyprusChampionshipPreview.columns.map((c) => (
                                <th key={c} className="px-2 py-2">
                                  {c}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {legBlock.rows.map((r, i) => (
                              <tr
                                key={`leg${legBlock.leg}-${r[1]}-${i}`}
                                className="border-b border-zinc-100 dark:border-zinc-800"
                              >
                                {r.map((cell, ci) => (
                                  <td
                                    key={ci}
                                    className="px-2 py-1.5 font-mono text-xs"
                                  >
                                    {cell}
                                  </td>
                                ))}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      ) : null}
    </div>
  );
}
