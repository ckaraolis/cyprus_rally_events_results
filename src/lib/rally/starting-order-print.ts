import type { Entry, Stage } from "./types";
import { formatNameWithNationality } from "@/lib/flags";
import {
  resolveStartingOrderTime,
  startingOrderPrintTitle,
} from "./leg-starting-order";
import {
  buildCyprusRallyPrintHeaderHtml,
  cyprusRallyPrintHeaderCss,
  usesCyprusRallyPrintBrand,
} from "./print-branding";
import {
  filterEntriesBySeries,
  usesDualSeriesEvent,
  type RallySeries,
} from "./dual-series";
import {
  injectPrintDateTimeFooter,
  injectPrintSignatureFooter,
} from "./print-signature";
import {
  promptPrintSignature,
  type PrintSignaturePromptMode,
} from "./print-signature-prompt";
import {
  injectStewardsFooter,
  type EventOfficials,
} from "./print-officials";
import {
  RALLY2_LEG2_START_FOOTNOTE,
  entryHasRally2OnStages,
  stageAllowsRally2,
} from "./results-timing";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isMobilePrintClient(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
}

function writeAndPrintHtml(
  html: string,
  options?: { landscape?: boolean },
): void {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  const landscape = options?.landscape === true;

  if (isMobilePrintClient()) {
    const w = window.open("", "_blank", "noopener,noreferrer");
    if (w) {
      w.document.open();
      w.document.write(html);
      w.document.close();
      window.setTimeout(() => {
        try {
          w.focus();
          w.print();
        } catch {
          // ignore print-block errors on some browsers
        }
      }, 450);
      return;
    }
  }

  const iframe = document.createElement("iframe");
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = landscape ? "1123px" : "794px";
  iframe.style.height = landscape ? "794px" : "1123px";
  iframe.style.border = "0";
  iframe.style.opacity = "0";
  iframe.style.pointerEvents = "none";
  iframe.setAttribute("aria-hidden", "true");
  document.body.appendChild(iframe);

  const cleanup = () => {
    window.setTimeout(() => {
      if (iframe.parentNode) iframe.parentNode.removeChild(iframe);
    }, 1000);
  };

  iframe.onload = () => {
    window.setTimeout(() => {
      try {
        const win = iframe.contentWindow;
        if (!win) return;
        win.focus();
        win.print();
      } finally {
        cleanup();
      }
    }, landscape ? 200 : 0);
  };

  const doc = iframe.contentDocument;
  if (!doc) {
    cleanup();
    return;
  }
  doc.open();
  doc.write(html);
  doc.close();
}

export type PrintHtmlBuildContext = {
  subject: string;
  /** Set when printing a dual-series (MERC / LOCAL) event. */
  series: RallySeries | null;
};

export type PrintHtmlDocumentOptions = {
  landscape?: boolean;
  /** Default sheet subject / title shown in the print dialog (editable). */
  defaultSubject: string;
  /**
   * When true, the dialog asks MERC vs LOCAL and `buildHtml` receives the choice.
   * Defaults from `usesDualSeriesEvent(eventName)` when `eventName` is passed.
   */
  dualSeries?: boolean;
  /** Used to auto-detect dual-series when `dualSeries` is omitted. */
  eventName?: string;
  /**
   * Official Final: show stewards (read-only); Yes adds DATE/TIME only.
   * Other sheets: show COC from event (read-only); Yes adds COC + DATE/TIME.
   * No → no officials / date-time footer.
   */
  signatureMode?: PrintSignaturePromptMode;
  /** Clerk of the Course from event Details (clerk mode). */
  clerkOfTheCourse?: string | null;
  /** Stewards from event Details (stewards mode). */
  stewards?: Pick<EventOfficials, "steward1" | "steward2" | "steward3">;
};

/**
 * Opens print options (subject, optional series, optional signature), then prints.
 * `buildHtml` runs after the dialog so subject / series filter apply to the sheet.
 * Yes → signature footer from event officials + date/time; No → no signature;
 * Esc/outside → cancel.
 */
export async function printHtmlDocument(
  buildHtml: (ctx: PrintHtmlBuildContext) => string,
  options: PrintHtmlDocumentOptions,
): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  const defaultSubject = options.defaultSubject.trim() || "Results";
  const dualSeries =
    options.dualSeries === true ||
    (options.dualSeries !== false &&
      !!options.eventName &&
      usesDualSeriesEvent(options.eventName));
  const signatureMode = options.signatureMode ?? "clerk";
  const clerkName = (options.clerkOfTheCourse ?? "").trim();
  const result = await promptPrintSignature({
    defaultSubject,
    dualSeries,
    mode: signatureMode,
    clerkOfTheCourse: clerkName,
    stewards: options.stewards,
  });
  if (result.action === "cancel") return false;
  const subject = result.subject.trim() || defaultSubject;
  let html = buildHtml({
    subject,
    series: dualSeries ? result.series : null,
  });
  if (result.action === "sign") {
    if (signatureMode === "stewards") {
      if (options.stewards) {
        html = injectStewardsFooter(html, {
          clerkOfTheCourse: "",
          steward1: options.stewards.steward1 ?? "",
          steward2: options.stewards.steward2 ?? "",
          steward3: options.stewards.steward3 ?? "",
        });
      }
      html = injectPrintDateTimeFooter(
        html,
        result.signature.date,
        result.signature.time,
      );
    } else {
      // Prefer event COC; dialog signature name is the same value when set.
      const name = clerkName || result.signature.name.trim();
      html = injectPrintSignatureFooter(html, {
        ...result.signature,
        name,
        title: result.signature.title || "Clerk of the Course",
      });
    }
  }
  writeAndPrintHtml(html, { landscape: options.landscape });
  return true;
}

export function normalizePrintLogoUrl(logoUrl: string | null | undefined): string {
  const raw = (logoUrl ?? "").trim();
  if (!raw) return "";
  if (
    raw.startsWith("data:") ||
    raw.startsWith("blob:") ||
    raw.startsWith("http://") ||
    raw.startsWith("https://") ||
    raw.startsWith("/")
  ) {
    return raw;
  }
  return `/${raw.replace(/^\/+/, "")}`;
}

/** Landscape one-page starting order sheet (Pos…Class left/name cols, Start time centered). */
export function buildStartingOrderPdfHtml(input: {
  eventName: string;
  leg: number;
  logoUrl: string;
  rows: Entry[];
  firstCarStartTime: string;
  intervalMinutes: number;
  startTimeByEntryId?: Record<string, string>;
  /** Sheet title under the logos (editable in the print dialog). */
  sheetTitle?: string;
  /** All event stages — used on LEG 2 to mark LEG1 Rally2 restarts with *. */
  stages?: Stage[];
}): string {
  const n = Math.max(input.rows.length, 1);
  const fontPt = Math.max(
    6,
    n <= 12 ? 10 : n <= 18 ? 9 : n <= 24 ? 8 : n <= 32 ? 7 : n <= 40 ? 6.5 : 6,
  );
  const padY = n <= 18 ? 1.6 : n <= 28 ? 1.1 : n <= 36 ? 0.7 : 0.45;
  const padX = n <= 24 ? 1.4 : 1.0;
  const logoH = n <= 20 ? 48 : n <= 30 ? 36 : 28;
  const titlePt = n <= 24 ? 15 : 12;
  const subPt = n <= 24 ? 10 : 8;

  const columns = [
    "Pos",
    "#",
    "Driver",
    "Co-driver",
    "Car",
    "Class",
    "Start time",
  ];
  // Center Pos/#, Class, and Start time (index 5+).
  const centerFrom = 5;
  const shouldCenter = (colIdx: number) => colIdx <= 1 || colIdx >= centerFrom;
  const orderForResolve = {
    firstCarStartTime: input.firstCarStartTime,
    intervalMinutes: input.intervalMinutes,
    startTimeByEntryId: input.startTimeByEntryId ?? {},
  };

  const leg1Stages = (input.stages ?? []).filter(stageAllowsRally2);
  const markRally2Restarts = input.leg === 2 && leg1Stages.length > 0;
  let hasRally2Marker = false;

  const tableRows =
    input.rows.length > 0
      ? input.rows.map((row, i) => {
          const rally2Restart =
            markRally2Restarts && entryHasRally2OnStages(row, leg1Stages);
          if (rally2Restart) hasRally2Marker = true;
          return [
            String(i + 1),
            rally2Restart
              ? `*${row.startNumber}`
              : String(row.startNumber),
            formatNameWithNationality(row.driver, row.driverCountryCode),
            formatNameWithNationality(row.coDriver, row.coDriverCountryCode),
            row.car || "—",
            row.class || "—",
            resolveStartingOrderTime(orderForResolve, row.id, i),
          ];
        })
      : [];

  const bodyHtml =
    tableRows.length > 0
      ? tableRows
          .map(
            (r) =>
              `<tr>${r
                .map((v, colIdx) => {
                  const center = shouldCenter(colIdx);
                  return `<td${center ? ' class="c"' : ""}>${escapeHtml(v)}</td>`;
                })
                .join("")}</tr>`,
          )
          .join("")
      : `<tr><td colspan="${columns.length}" class="c" style="color:#666;">No starters in starting order.</td></tr>`;

  const footnoteHtml =
    hasRally2Marker
      ? `<p class="footnote">${escapeHtml(RALLY2_LEG2_START_FOOTNOTE)}</p>`
      : "";

  const logoUrl = normalizePrintLogoUrl(input.logoUrl);
  const sheetTitle =
    (input.sheetTitle ?? "").trim() || startingOrderPrintTitle(input.leg);
  const branded = usesCyprusRallyPrintBrand(input.eventName);
  const headerHtml = branded
    ? buildCyprusRallyPrintHeaderHtml({
        sheetTitle,
        logoMaxHeightPx: Math.max(logoH, 58),
      })
    : `<div class="header">${
        logoUrl
          ? `<img src="${escapeHtml(logoUrl)}" alt="Event logo" class="logo" />`
          : ""
      }<h1>${escapeHtml(input.eventName)}</h1><h2>${escapeHtml(sheetTitle)}</h2></div>`;

  return `<!doctype html><html><head><meta charset="utf-8" /><title>${escapeHtml(input.eventName)} - ${escapeHtml(sheetTitle)}</title><style>
  @page { size: A4 landscape; margin: 8mm; }
  html, body { margin: 0; padding: 0; color: #111; background: #fff; font-family: Arial, Helvetica, sans-serif; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .page { width: 281mm; max-width: 100%; margin: 0 auto; box-sizing: border-box; }
  .header { display: flex; flex-direction: column; align-items: center; gap: 2px; margin: 0 0 5mm; text-align: center; }
  .logo { max-height: ${logoH}px; width: auto; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  h1 { margin: 0; font-size: ${titlePt}pt; line-height: 1.15; }
  h2 { margin: 2px 0 0; font-size: ${subPt}pt; font-weight: 600; line-height: 1.2; }
  h3 { margin: 1px 0 0; font-size: ${Math.max(7, subPt - 1)}pt; font-weight: 500; color: #444; text-transform: uppercase; letter-spacing: .04em; }
  .footnote { margin: 3mm 0 0; font-size: ${Math.max(6.5, fontPt - 1)}pt; line-height: 1.25; color: #222; }
  ${branded ? cyprusRallyPrintHeaderCss(logoH) : ""}
  table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: ${fontPt}pt; }
  th, td { border: 1px solid #bdbdbd; padding: ${padY}mm ${padX}mm; vertical-align: middle; line-height: 1.2; word-wrap: break-word; }
  th { background: #f0f0f0; font-weight: 700; }
  th.c, td.c { text-align: center; }
  th.l, td.l { text-align: left; }
  col.c-pos { width: 5%; }
  col.c-num { width: 4%; }
  th:nth-child(1), th:nth-child(2), td:nth-child(1), td:nth-child(2) { white-space: nowrap; word-wrap: normal; overflow: visible; }
  col.c-driver, col.c-codriver { width: 18%; }
  col.c-car { width: 16%; }
  col.c-class { width: 8%; }
  col.c-time { width: 12%; }
  @media print { @page { size: A4 landscape; margin: 8mm; } html, body { margin: 0; } .page { width: auto; } }
  @media screen { body { padding: 12px; background: #e8e8e8; } .page { background: #fff; padding: 8mm; box-shadow: 0 1px 6px rgba(0,0,0,.2); } }
  </style></head><body><div class="page">${headerHtml}<table><colgroup>
      <col class="c-pos" /><col class="c-num" />
      <col class="c-driver" /><col class="c-codriver" /><col class="c-car" /><col class="c-class" />
      <col class="c-time" />
    </colgroup><thead><tr>${columns
      .map((c, colIdx) => {
        const cls = shouldCenter(colIdx) ? "c" : "l";
        return `<th class="${cls}">${escapeHtml(c)}</th>`;
      })
      .join("")}</tr></thead><tbody>${bodyHtml}</tbody></table>${footnoteHtml}</div></body></html>`;
}

export async function printStartingOrderPdf(input: {
  eventName: string;
  leg: number;
  logoUrl: string;
  rows: Entry[];
  firstCarStartTime: string;
  intervalMinutes: number;
  startTimeByEntryId?: Record<string, string>;
  stages?: Stage[];
  clerkOfTheCourse?: string | null;
}): Promise<boolean> {
  const defaultSubject = startingOrderPrintTitle(input.leg);
  return printHtmlDocument(
    ({ subject, series }) => {
      const rows =
        series != null
          ? filterEntriesBySeries(input.rows, series)
          : input.rows;
      return buildStartingOrderPdfHtml({
        eventName: input.eventName,
        leg: input.leg,
        logoUrl: input.logoUrl,
        rows,
        firstCarStartTime: input.firstCarStartTime,
        intervalMinutes: input.intervalMinutes,
        startTimeByEntryId: input.startTimeByEntryId,
        stages: input.stages,
        sheetTitle: subject,
      });
    },
    {
      landscape: true,
      defaultSubject,
      eventName: input.eventName,
      clerkOfTheCourse: input.clerkOfTheCourse,
    },
  );
}
