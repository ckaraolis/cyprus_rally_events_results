import type { RallySeries } from "./dual-series";
import type { EventOfficials } from "./print-officials";
import type { PrintSignature } from "./print-signature";

export type PrintSignaturePromptResult =
  | {
      action: "sign";
      signature: PrintSignature;
      subject: string;
      series: RallySeries | null;
    }
  | { action: "skip"; subject: string; series: RallySeries | null }
  | { action: "cancel" };

export type PrintSignaturePromptMode = "clerk" | "stewards";

export type PrintSignaturePromptOptions = {
  /** Prefilled sheet title shown at the top of the PDF (editable). */
  defaultSubject?: string;
  /** When true, dialog asks MERC vs LOCAL before printing. */
  dualSeries?: boolean;
  /**
   * `clerk` (default): show COC from event Details (read-only); edit subject/date/time.
   * `stewards`: Official Final — show event stewards (read-only); edit subject/date/time only.
   */
  mode?: PrintSignaturePromptMode;
  /** Clerk of the Course from event Details (used when mode is `clerk`). */
  clerkOfTheCourse?: string;
  /** Stewards from event Details (used when mode is `stewards`). */
  stewards?: Pick<EventOfficials, "steward1" | "steward2" | "steward3">;
};

type PromptListener = (open: boolean, options: PrintSignaturePromptOptions) => void;

let resolver: ((value: PrintSignaturePromptResult) => void) | null = null;
let currentOptions: PrintSignaturePromptOptions = {};
const listeners = new Set<PromptListener>();

export function subscribePrintSignaturePrompt(
  listener: PromptListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isPrintSignaturePromptOpen(): boolean {
  return resolver != null;
}

function notify(open: boolean): void {
  listeners.forEach((l) => l(open, currentOptions));
}

/**
 * Opens the print dialog (must have PrintSignatureHost mounted).
 * - sign: Yes — print with signature footer + subject (+ series when dual)
 * - skip: No — print without signature, still with subject (+ series when dual)
 * - cancel: Esc / click outside — do not print
 */
export function promptPrintSignature(
  options: PrintSignaturePromptOptions = {},
): Promise<PrintSignaturePromptResult> {
  if (typeof window === "undefined") {
    return Promise.resolve({ action: "cancel" });
  }
  if (resolver) {
    // Replace any stalled prompt so a new Print click is not blocked.
    resolver({ action: "cancel" });
    resolver = null;
  }
  currentOptions = options;
  return new Promise((resolve) => {
    resolver = resolve;
    notify(true);
    if (listeners.size === 0) {
      window.setTimeout(() => {
        if (resolver === resolve) {
          resolver = null;
          resolve({ action: "cancel" });
        }
      }, 0);
    }
  });
}

export function resolvePrintSignaturePrompt(
  value: PrintSignaturePromptResult,
): void {
  const r = resolver;
  resolver = null;
  currentOptions = {};
  notify(false);
  r?.(value);
}
