import fs from "fs/promises";
import path from "path";
import { unstable_noStore as noStore } from "next/cache";
import { defaultRallyConfig } from "./defaults";
import { normalizeCountryCode } from "@/lib/flags";
import {
  loadConfigFromDb,
  loadEventLiveFromDb,
  patchEventEntriesInDb,
  saveConfigToDb,
} from "./db-store";
import type {
  Entry,
  EventStatus,
  EventType,
  OfficialNoticeCategory,
  RallyEvent,
  RallySiteConfig,
  SiteSettings,
  SpeedRunImportStatus,
  Stage,
  StageProgressStatus,
} from "./types";
import { normalizeLegStartingOrders } from "./leg-starting-order";
import { normalizeStageKind } from "./stage-kind";
import { normalizeShakedownPassCount } from "./shakedown-passes";
import {
  normalizeCyNational,
  normalizeMixNovice,
  normalizeRallySeries,
} from "./dual-series";
import { normalizeSpeedBestMode } from "./results-timing";
import { normalizeEventOfficials } from "./print-officials";

const CONFIG_PATH = path.join(process.cwd(), "data", "rally-site.json");
const DB_READS = process.env.RALLY_DB_READS === "1";
const DB_WRITES = process.env.RALLY_DB_WRITES === "1";
const FILE_WRITES = process.env.RALLY_FILE_WRITES !== "0";

/** Cap how long we wait on Postgres per request so pages don’t hang when the DB is slow or wedged. */
const DB_READ_TIMEOUT_MS = (() => {
  const n = Number(process.env.RALLY_DB_READ_TIMEOUT_MS);
  if (Number.isFinite(n) && n >= 500) return Math.min(n, 120_000);
  return 8_000;
})();

const OFFICIAL_NOTICE_DEFAULT_CATEGORIES: OfficialNoticeCategory[] = [
  "Supplementary Regulations",
  "Bulletins",
  "Steward Decisions",
  "Sportity",
  "Other",
];

function normalizeOfficialNoticeCategory(v: unknown): string {
  if (typeof v !== "string") return "Other";
  const s = v.trim();
  if (!s) return "Other";
  return s.slice(0, 80);
}

function normalizeOfficialNoticeCustomCategories(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const dedupe = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const v = item.trim().slice(0, 80);
    if (!v) continue;
    if (OFFICIAL_NOTICE_DEFAULT_CATEGORIES.includes(v as OfficialNoticeCategory)) {
      continue;
    }
    dedupe.add(v);
  }
  return [...dedupe];
}

function normalizeOfficialNoticeDocuments(
  raw: unknown,
): RallyEvent["officialNoticeDocuments"] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      const o =
        item && typeof item === "object"
          ? (item as Record<string, unknown>)
          : {};
      const id =
        typeof o.id === "string" && o.id.trim()
          ? o.id.trim()
          : crypto.randomUUID();
      const title =
        typeof o.title === "string" && o.title.trim() ? o.title.trim().slice(0, 180) : "";
      const url = typeof o.url === "string" ? o.url.trim() : "";
      if (!title || !url) return null;
      const fileName =
        typeof o.fileName === "string" && o.fileName.trim()
          ? o.fileName.trim().slice(0, 220)
          : "document";
      const password =
        typeof o.password === "string" ? o.password.trim().slice(0, 120) : "";
      return {
        id,
        title,
        category: normalizeOfficialNoticeCategory(o.category),
        url,
        fileName,
        uploadedAt:
          typeof o.uploadedAt === "string" && o.uploadedAt.trim()
            ? o.uploadedAt
            : new Date().toISOString(),
        password,
      };
    })
    .filter((x): x is RallyEvent["officialNoticeDocuments"][number] => Boolean(x));
}

function normalizeProgressStatus(v: unknown): StageProgressStatus {
  if (
    v === "live" ||
    v === "completed" ||
    v === "pending" ||
    v === "cancelled" ||
    v === "stopped"
  ) {
    return v;
  }
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    if (
      t === "live" ||
      t === "completed" ||
      t === "pending" ||
      t === "cancelled" ||
      t === "stopped"
    ) {
      return t;
    }
  }
  return "pending";
}

function normalizeStartNumber(sn: unknown): number {
  if (typeof sn === "number" && Number.isFinite(sn)) return Math.floor(sn);
  if (typeof sn === "string") {
    const n = Number.parseInt(sn.trim(), 10);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function normalizeFirstCarStartTime(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (!t) return null;
  if (t.length > 16) return t.slice(0, 16);
  return t;
}

function normalizeLeg(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 1;
  const n = Math.floor(v);
  return n >= 1 ? n : 1;
}

function normalizeDateOnly(v: unknown): string {
  if (typeof v !== "string") return "";
  const s = v.trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : "";
}

function normalizeEventType(v: unknown): EventType {
  return v === "speed" ? "speed" : "rally";
}

function normalizeRallyStageAlgeConfig(
  raw: unknown,
): RallyEvent["rallyStageAlgeConfig"] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: RallyEvent["rallyStageAlgeConfig"] = {};
  for (const [stageId, cfgRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!cfgRaw || typeof cfgRaw !== "object" || Array.isArray(cfgRaw)) continue;
    const cfg = cfgRaw as Record<string, unknown>;
    out[stageId] = {
      startDeviceId:
        typeof cfg.startDeviceId === "string" ? cfg.startDeviceId.trim() : "",
      startChannelId:
        typeof cfg.startChannelId === "string" ? cfg.startChannelId.trim() : "0",
      finishDeviceId:
        typeof cfg.finishDeviceId === "string" ? cfg.finishDeviceId.trim() : "",
      finishChannelId:
        typeof cfg.finishChannelId === "string" ? cfg.finishChannelId.trim() : "1",
      gpsSectionId:
        typeof cfg.gpsSectionId === "string" ? cfg.gpsSectionId.trim() : "",
    };
  }
  return out;
}

function normalizeSpeedRunImportStatus(v: unknown): SpeedRunImportStatus {
  if (v === "live" || v === "completed" || v === "scheduled") return v;
  return "scheduled";
}

function normalizeManualStatus(v: unknown): EventStatus {
  if (v === "draft" || v === "upcoming" || v === "live" || v === "completed") {
    return v;
  }
  // Backward compatibility for older data.
  if (v === "final") return "completed";
  return "draft";
}

/** Draft and Completed stay as set in admin; otherwise status follows start/end dates. */
function deriveStatusFromDates(
  manual: EventStatus,
  dateStart: string,
  dateEnd: string,
): EventStatus {
  // Organizer-chosen Completed must stick (do not force back to Live from dates).
  if (manual === "draft" || manual === "completed") return manual;
  const today = new Date().toISOString().slice(0, 10);
  if (dateStart && today < dateStart) return "upcoming";
  if (dateEnd && today > dateEnd) return "completed";
  if (dateStart && today >= dateStart) return "live";
  return manual;
}

function normalizeStage(raw: unknown): Stage {
  const o =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const km = o.distanceKm;
  const kind = normalizeStageKind(o.kind);
  return {
    id: typeof o.id === "string" ? o.id : crypto.randomUUID(),
    name: typeof o.name === "string" ? o.name : "Stage",
    order: typeof o.order === "number" ? o.order : 0,
    leg: normalizeLeg(o.leg),
    kind,
    ...(kind === "shakedown"
      ? { shakedownPassCount: normalizeShakedownPassCount(o.shakedownPassCount) }
      : {}),
    distanceKm: typeof km === "number" ? km : null,
    firstCarStartTime: normalizeFirstCarStartTime(o.firstCarStartTime),
    progressStatus: normalizeProgressStatus(o.progressStatus),
  };
}

function normalizeEntry(raw: unknown): Entry {
  const o =
    raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const sn = normalizeStartNumber(o.startNumber);
  const trialStartTime =
    typeof o.trialStartTime === "string" ? o.trialStartTime : "";
  const trialFinishTime =
    typeof o.trialFinishTime === "string" ? o.trialFinishTime : "";
  const run1StartTime = typeof o.run1StartTime === "string" ? o.run1StartTime : "";
  const run1FinishTime =
    typeof o.run1FinishTime === "string" ? o.run1FinishTime : "";
  const run2StartTime = typeof o.run2StartTime === "string" ? o.run2StartTime : "";
  const run2FinishTime =
    typeof o.run2FinishTime === "string" ? o.run2FinishTime : "";
  const run3StartTime = typeof o.run3StartTime === "string" ? o.run3StartTime : "";
  const run3FinishTime =
    typeof o.run3FinishTime === "string" ? o.run3FinishTime : "";
  return {
    id: typeof o.id === "string" ? o.id : crypto.randomUUID(),
    startNumber: sn,
    entrance: typeof o.entrance === "string" ? o.entrance : "",
    start: o.start !== false,
    trialStartTime,
    trialFinishTime,
    run1StartTime,
    run1FinishTime,
    run2StartTime,
    run2FinishTime,
    run3StartTime,
    run3FinishTime,
    driver: typeof o.driver === "string" ? o.driver : "",
    coDriver: typeof o.coDriver === "string" ? o.coDriver : "",
    car: typeof o.car === "string" ? o.car : "",
    class: typeof o.class === "string" ? o.class : "",
    driverCountryCode: normalizeCountryCode(o.driverCountryCode),
    coDriverCountryCode: normalizeCountryCode(o.coDriverCountryCode),
    series: normalizeRallySeries(o.series),
    cyNational: normalizeCyNational(o.cyNational),
    mixNovice: normalizeMixNovice(o.mixNovice),
  };
}

function normalizeEvent(raw: unknown): RallyEvent {
  if (!raw || typeof raw !== "object") {
    return {
      id: crypto.randomUUID(),
      name: "Event",
      logoUrl: "",
      type: "rally",
      dateStart: "",
      dateEnd: "",
      location: "",
      status: "draft",
      speedRunImportStatus: {
        trial: "scheduled",
        run1: "scheduled",
        run2: "scheduled",
        run3: "scheduled",
      },
      algeTriggerCountByKey: {},
      rallyStageAlgeConfig: {},
      officialNoticeCustomCategories: [],
      officialNoticeDocuments: [],
      legStartingOrders: {},
      finalResultsPublished: false,
      speedBestMode: "fastest-run",
      gpsAlgeAutoBib: false,
      gpsServerUrl: "",
      clerkOfTheCourse: "",
      steward1: "",
      steward2: "",
      steward3: "",
      stages: [],
      entries: [],
    };
  }
  const o = raw as Record<string, unknown>;
  const dateStart = normalizeDateOnly(o.dateStart);
  const dateEnd = normalizeDateOnly(o.dateEnd);
  const manualStatus = normalizeManualStatus(o.status);
  const status = deriveStatusFromDates(manualStatus, dateStart, dateEnd);
  const stages = Array.isArray(o.stages)
    ? o.stages.map(normalizeStage)
    : [];
  const entries = Array.isArray(o.entries)
    ? o.entries.map(normalizeEntry)
    : [];
  return {
    id: typeof o.id === "string" ? o.id : crypto.randomUUID(),
    name: typeof o.name === "string" ? o.name : "Event",
    logoUrl: typeof o.logoUrl === "string" ? o.logoUrl.trim() : "",
    type: normalizeEventType(o.type),
    dateStart,
    dateEnd,
    location: typeof o.location === "string" ? o.location : "",
    status,
    speedRunImportStatus: {
      trial: normalizeSpeedRunImportStatus(
        (o.speedRunImportStatus as Record<string, unknown> | undefined)?.trial,
      ),
      run1: normalizeSpeedRunImportStatus(
        (o.speedRunImportStatus as Record<string, unknown> | undefined)?.run1,
      ),
      run2: normalizeSpeedRunImportStatus(
        (o.speedRunImportStatus as Record<string, unknown> | undefined)?.run2,
      ),
      run3: normalizeSpeedRunImportStatus(
        (o.speedRunImportStatus as Record<string, unknown> | undefined)?.run3,
      ),
    },
    algeTriggerCountByKey:
      o.algeTriggerCountByKey &&
      typeof o.algeTriggerCountByKey === "object" &&
      !Array.isArray(o.algeTriggerCountByKey)
        ? Object.fromEntries(
            Object.entries(o.algeTriggerCountByKey as Record<string, unknown>).map(
              ([k, v]) => [k, typeof v === "number" && Number.isFinite(v) ? v : 0],
            ),
          )
        : {},
    rallyStageAlgeConfig: normalizeRallyStageAlgeConfig(
      o.rallyStageAlgeConfig,
    ),
    officialNoticeCustomCategories: normalizeOfficialNoticeCustomCategories(
      o.officialNoticeCustomCategories,
    ),
    officialNoticeDocuments: normalizeOfficialNoticeDocuments(
      o.officialNoticeDocuments,
    ),
    legStartingOrders: normalizeLegStartingOrders(o.legStartingOrders),
    finalResultsPublished: o.finalResultsPublished === true,
    speedBestMode: normalizeSpeedBestMode(o.speedBestMode),
    gpsAlgeAutoBib: o.gpsAlgeAutoBib === true,
    gpsServerUrl:
      typeof o.gpsServerUrl === "string" ? o.gpsServerUrl.trim().replace(/\/$/, "") : "",
    ...(() => {
      const off = normalizeEventOfficials(o);
      return {
        clerkOfTheCourse: off.clerkOfTheCourse,
        steward1: off.steward1,
        steward2: off.steward2,
        steward3: off.steward3,
      };
    })(),
    stages,
    entries,
  };
}

function normalizeConfig(raw: unknown): RallySiteConfig {
  if (!raw || typeof raw !== "object") {
    return { ...defaultRallyConfig, updatedAt: new Date().toISOString() };
  }
  const o = raw as Partial<RallySiteConfig>;
  const site: SiteSettings = sanitizeSiteBranding({
    ...defaultRallyConfig.site,
    ...(typeof o.site === "object" && o.site !== null ? o.site : {}),
  });
  const events = Array.isArray(o.events)
    ? o.events.map(normalizeEvent)
    : defaultRallyConfig.events;
  return {
    site,
    events,
    updatedAt:
      typeof o.updatedAt === "string" ? o.updatedAt : new Date().toISOString(),
  };
}

/**
 * Replace retired "Cyprus Rally Championship" branding on load so public pages
 * and search snippets never serve the old wording (legal).
 */
function sanitizeSiteBranding(site: SiteSettings): SiteSettings {
  const title = (site.resultsPageTitle ?? "").trim();
  const subtitle = (site.resultsPageSubtitle ?? "").trim();
  const titleLower = title.toLowerCase();
  const subtitleLower = subtitle.toLowerCase();
  const titleLooksRetired =
    !title ||
    titleLower.includes("cyprus rally championship") ||
    titleLower.includes("cyprus speed & rally championship") ||
    titleLower.includes("cyprus speed and rally championship");
  const subtitleLooksRetired =
    !subtitle ||
    subtitleLower.includes("championship") ||
    subtitleLower.includes("cyprus rally") ||
    subtitleLower.includes("national championship");
  return {
    ...site,
    resultsPageTitle: titleLooksRetired
      ? "Speed & Rally - Live Results"
      : title,
    resultsPageSubtitle: subtitleLooksRetired
      ? "Only Speed & Rally Events Results"
      : subtitle,
  };
}

/** True if `a` is strictly newer than `b` (ISO timestamps from saves). */
function isConfigNewerThan(a: string, b: string): boolean {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (!Number.isNaN(ta) && !Number.isNaN(tb)) return ta > tb;
  return a > b;
}

/**
 * When DB writes fail but JSON still saves, DB can be stale while `RALLY_DB_READS=1`.
 * Prefer whichever source has the newer `updatedAt` so the public site matches admin saves.
 */
export async function loadRallyConfig(): Promise<RallySiteConfig> {
  noStore();
  let fromFile: RallySiteConfig | null = null;
  try {
    const raw = await fs.readFile(CONFIG_PATH, "utf-8");
    fromFile = normalizeConfig(JSON.parse(raw) as unknown);
  } catch {
    // no file yet
  }

  if (!DB_READS) {
    if (fromFile) return fromFile;
    return { ...defaultRallyConfig };
  }

  try {
    const raced = await Promise.race([
      loadConfigFromDb().then((v) => ({ kind: "db" as const, v })),
      new Promise<{ kind: "timeout" }>((resolve) =>
        setTimeout(() => resolve({ kind: "timeout" }), DB_READ_TIMEOUT_MS),
      ),
    ]);
    if (raced.kind === "timeout") {
      console.warn(
        `[rally] Database read exceeded ${DB_READ_TIMEOUT_MS}ms; using data/rally-site.json if present. Set RALLY_DB_READS=0 or fix DATABASE_URL.`,
      );
    } else if (raced.v) {
      const dbNorm = normalizeConfig(raced.v);
      if (!fromFile) return dbNorm;
      // Prefer the file only when it is newer *and* not a thinner snapshot than
      // Postgres (e.g. a branding-only JSON rewrite must not hide DB events).
      const fileNewer = isConfigNewerThan(fromFile.updatedAt, dbNorm.updatedAt);
      const fileHasFewerEvents = fromFile.events.length < dbNorm.events.length;
      if (fileNewer && !fileHasFewerEvents) {
        console.warn(
          "[rally] Serving data/rally-site.json (newer than Postgres). Fix DATABASE_URL / resume Supabase so DB saves succeed, or set RALLY_DB_READS=0 to read JSON only.",
        );
        return fromFile;
      }
      if (fileNewer && fileHasFewerEvents) {
        console.warn(
          `[rally] Ignoring newer data/rally-site.json (${fromFile.events.length} events) in favor of Postgres (${dbNorm.events.length} events). Keeping sanitized site branding from file.`,
        );
        return {
          ...dbNorm,
          site: sanitizeSiteBranding({
            ...dbNorm.site,
            resultsPageTitle: fromFile.site.resultsPageTitle,
            resultsPageSubtitle: fromFile.site.resultsPageSubtitle,
          }),
        };
      }
      return dbNorm;
    }
  } catch {
    // DB unreachable or query error — use file if present
  }

  if (fromFile) {
    console.warn(
      "[rally] Using data/rally-site.json (database empty or unreachable). Restore DATABASE_URL for Postgres-backed reads.",
    );
    return fromFile;
  }
  return { ...defaultRallyConfig };
}

function prismaErrorCode(e: unknown): string | undefined {
  if (typeof e === "object" && e !== null && "code" in e) {
    const c = (e as { code: unknown }).code;
    return typeof c === "string" ? c : undefined;
  }
  return undefined;
}

export async function saveRallyConfig(config: RallySiteConfig): Promise<void> {
  const next: RallySiteConfig = {
    ...config,
    site: sanitizeSiteBranding(config.site),
    updatedAt: new Date().toISOString(),
  };
  if (DB_WRITES) {
    try {
      await saveConfigToDb(next);
    } catch (e) {
      if (!FILE_WRITES) throw e;
      const code = prismaErrorCode(e);
      console.warn(
        `[rally] Database save failed${code ? ` (${code})` : ""}; wrote data/rally-site.json only. Fix DATABASE_URL or resume the Supabase project; set RALLY_DB_WRITES=0 to disable DB until it is reachable.`,
        e,
      );
    }
  }
  if (FILE_WRITES) {
    await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
    await fs.writeFile(CONFIG_PATH, JSON.stringify(next, null, 2), "utf-8");
  }
}

/**
 * Persist entry timing for one event without rewriting every event/stage.
 * On Vercel (DB writes on, file writes off) skips a full config reload.
 */
export async function saveEventEntriesFast(
  eventId: string,
  entries: Entry[],
): Promise<void> {
  const updatedAt = new Date().toISOString();

  // Production path: patch one event in Postgres only (no full-site read).
  if (DB_WRITES && !FILE_WRITES) {
    try {
      await patchEventEntriesInDb(eventId, entries, updatedAt);
      return;
    } catch (e) {
      console.warn(
        "[rally] Fast entry save failed; falling back to full config save.",
        e,
      );
    }
  }

  const config = await loadRallyConfig();
  const i = config.events.findIndex((e) => e.id === eventId);
  if (i === -1) throw new Error("Event not found");
  config.events[i] = { ...config.events[i]!, entries };
  const next: RallySiteConfig = {
    ...config,
    site: sanitizeSiteBranding(config.site),
    updatedAt,
  };
  if (DB_WRITES) {
    try {
      await patchEventEntriesInDb(eventId, entries, next.updatedAt);
    } catch (e) {
      console.warn(
        "[rally] Fast entry save failed; falling back to full config save.",
        e,
      );
      await saveConfigToDb(next);
    }
  }
  if (FILE_WRITES) {
    await fs.mkdir(path.dirname(CONFIG_PATH), { recursive: true });
    await fs.writeFile(CONFIG_PATH, JSON.stringify(next, null, 2), "utf-8");
  }
}

/**
 * Lightweight public poll payload for one event (stages + entries + live stamp).
 */
export async function loadEventLiveSnapshot(
  eventId: string,
): Promise<{ event: RallyEvent; updatedAt: string } | null> {
  noStore();
  if (DB_READS) {
    try {
      const raced = await Promise.race([
        loadEventLiveFromDb(eventId).then((v) => ({ kind: "db" as const, v })),
        new Promise<{ kind: "timeout" }>((resolve) =>
          setTimeout(() => resolve({ kind: "timeout" }), DB_READ_TIMEOUT_MS),
        ),
      ]);
      if (raced.kind === "db" && raced.v) return raced.v;
    } catch {
      // fall through to full config / file
    }
  }
  const config = await loadRallyConfig();
  const event = config.events.find((e) => e.id === eventId);
  if (!event) return null;
  return { event, updatedAt: config.updatedAt };
}
