export type EventStatus = "draft" | "upcoming" | "live" | "completed";
export type EventType = "rally" | "speed";
export type SpeedRunImportStatus = "scheduled" | "live" | "completed";
/**
 * Speed Best Time scoring (Trial never counts in either mode):
 * - `fastest-run` = faster of 1st/2nd run — default
 * - `best-2-of-3` = sum of the two fastest among 1st/2nd/3rd Run
 */
export type SpeedBestMode = "fastest-run" | "best-2-of-3";
/** Timed speed slots (Trial + up to three competitive runs). */
export type SpeedRunId = "trial" | "run1" | "run2" | "run3";
export type OfficialNoticeCategory =
  | "Supplementary Regulations"
  | "Bulletins"
  | "Steward Decisions"
  | "Sportity"
  | "Other";

/** Public “Stage results” bar: yellow / green / red / black / blue. */
export type StageProgressStatus =
  | "pending"
  | "live"
  | "completed"
  | "cancelled"
  | "stopped";

/** Competitive SS vs optional pre-event stages (times only; not in rally results). */
export type StageKind = "ss" | "shakedown" | "qualify";

/** Dual-series Cyprus/Test events: MERC vs NATIONAL championship. */
export type RallySeries = "merc" | "national";

export interface SiteSettings {
  resultsPageTitle: string;
  resultsPageSubtitle: string;
  resultsStatusLabel: string;
  featuredEventId: string | null;
  /** Short note shown on the public results page */
  publicFooterNote: string;
}

export interface Stage {
  id: string;
  name: string;
  order: number;
  /** 1-based leg for itinerary grouping (e.g. SS1–SS2 = leg 1, SS3 = leg 2). */
  leg: number;
  /**
   * `ss` = competitive special stage (counts in results).
   * `shakedown` / `qualify` = pre-event only (itinerary + timing; not in results).
   */
  kind: StageKind;
  /** Shakedown only: how many timed passes are allowed (2 or 3). Default 3. */
  shakedownPassCount?: 2 | 3;
  distanceKm: number | null;
  /** Local time when car 1 starts the stage (HH:mm from admin). Null = TBA. */
  firstCarStartTime: string | null;
  progressStatus: StageProgressStatus;
}

export interface Entry {
  id: string;
  startNumber: number;
  /** Optional entrance identifier/category used by organizers. */
  entrance: string;
  /** Admin-only start permission: false = exclude from live/final result pages. */
  start: boolean;
  /** Speed event (trial run) start time entered by admin, HH:mm[:ss]. */
  trialStartTime: string;
  /** Speed event (trial run) finish time entered by admin, HH:mm[:ss]. */
  trialFinishTime: string;
  /** Speed event (1st run) start time entered by admin. */
  run1StartTime: string;
  /** Speed event (1st run) finish time entered by admin. */
  run1FinishTime: string;
  /** Speed event (2nd run) start time entered by admin. */
  run2StartTime: string;
  /** Speed event (2nd run) finish time entered by admin. */
  run2FinishTime: string;
  /** Speed event (3rd run) start — used when Best Time scoring is best-2-of-3. */
  run3StartTime: string;
  /** Speed event (3rd run) finish — used when Best Time scoring is best-2-of-3. */
  run3FinishTime: string;
  driver: string;
  coDriver: string;
  car: string;
  class: string;
  /** ISO 3166-1 alpha-2 (e.g. CY, GR) — flag before driver on stage results */
  driverCountryCode: string;
  /** Optional — flag before co-driver when set */
  coDriverCountryCode: string;
  /**
   * Dual-series events (Cyprus Rally / Test): which series this crew runs.
   * Default `merc` when unset.
   */
  series?: RallySeries;
  /**
   * Dual-series: Yes = counts in Cyprus Rally Challenge final (admin-only sheet).
   * Default false when unset.
   */
  cyNational?: boolean;
  /**
   * Mix / Novice: hidden from LEG 1 results; shown only on LEG 2+ results.
   * Default false when unset.
   */
  mixNovice?: boolean;
}

/** Admin starting order for one rally leg (TC / ceremonial start list). */
export interface LegStartingOrder {
  /** 1-based leg number, or `0` for Qualify. */
  leg: number;
  /** Entry IDs in start order (index 0 = first car away). */
  entryIds: string[];
  /** HH:mm start time for the first car. */
  firstCarStartTime: string;
  /** Minutes between consecutive cars. */
  intervalMinutes: number;
  /**
   * Optional per-entry HH:mm overrides after auto-fill.
   * Missing entry id → use firstCarStartTime + index × intervalMinutes.
   */
  startTimeByEntryId: Record<string, string>;
}

export interface RallyEvent {
  id: string;
  name: string;
  /** Optional public logo URL shown above the rally title and in printed sheets. */
  logoUrl: string;
  type: EventType;
  dateStart: string;
  dateEnd: string;
  location: string;
  status: EventStatus;
  /** ALGE import gate per speed run (only "live" should accept imports). */
  speedRunImportStatus: {
    trial: SpeedRunImportStatus;
    run1: SpeedRunImportStatus;
    run2: SpeedRunImportStatus;
    run3: SpeedRunImportStatus;
  };
  /** Last observed ALGE trigger counts per polling key. */
  algeTriggerCountByKey: Record<string, number>;
  /** Rally stage → ALGE start/finish devices (concurrent SS can use different clocks). */
  rallyStageAlgeConfig: Record<
    string,
    {
      startDeviceId: string;
      startChannelId: string;
      finishDeviceId: string;
      finishChannelId: string;
      /** GPS app stage section id (KMZ stage line) for start/finish proximity. */
      gpsSectionId: string;
    }
  >;
  /**
   * When true, ALGE triggers ignore the clock bib and use the nearest GPS car
   * within 500m of that stage’s start or finish (via gpsServerUrl).
   */
  gpsAlgeAutoBib: boolean;
  /** Public base URL of the Rally GPS server (no trailing slash required). */
  gpsServerUrl: string;
  /** Custom category names for Official Notice Board. */
  officialNoticeCustomCategories: string[];
  /** Uploaded documents / links for Official Notice Board. */
  officialNoticeDocuments: Array<{
    id: string;
    title: string;
    category: OfficialNoticeCategory | string;
    url: string;
    fileName: string;
    uploadedAt: string;
    /** Optional access password (e.g. Sportity event code), shown under the link. */
    password: string;
  }>;
  /** Per-leg starting order + first-car time / interval (admin Starting Order tab). */
  legStartingOrders: Record<string, LegStartingOrder>;
  /**
   * When false (default), the public Official Final Results tab is hidden.
   * Stewards publish via Admin → Official Final Results.
   */
  finalResultsPublished: boolean;
  /**
   * Speed events only. How Best Time / Official Final is calculated.
   * Default `fastest-run` when unset.
   */
  speedBestMode?: SpeedBestMode;
  /** Clerk of the Course — shown on non-final print sheets. */
  clerkOfTheCourse?: string;
  /** President of the Stewards — Official Final Results only. */
  steward1?: string;
  /** Steward — Official Final Results only. */
  steward2?: string;
  /** Steward — Official Final Results only. */
  steward3?: string;
  stages: Stage[];
  entries: Entry[];
}

export interface RallySiteConfig {
  site: SiteSettings;
  events: RallyEvent[];
  updatedAt: string;
}
