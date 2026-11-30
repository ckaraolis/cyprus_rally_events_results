/** Event officials for print footers. */

export type EventOfficials = {
  clerkOfTheCourse: string;
  steward1: string;
  steward2: string;
  steward3: string;
};

export function emptyEventOfficials(): EventOfficials {
  return {
    clerkOfTheCourse: "",
    steward1: "",
    steward2: "",
    steward3: "",
  };
}

export function normalizeEventOfficials(raw: unknown): EventOfficials {
  const empty = emptyEventOfficials();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return empty;
  const o = raw as Record<string, unknown>;
  const stewards = Array.isArray(o.stewards) ? o.stewards : null;
  return {
    clerkOfTheCourse:
      typeof o.clerkOfTheCourse === "string" ? o.clerkOfTheCourse.trim() : "",
    steward1:
      typeof o.steward1 === "string"
        ? o.steward1.trim()
        : typeof stewards?.[0] === "string"
          ? stewards[0].trim()
          : "",
    steward2:
      typeof o.steward2 === "string"
        ? o.steward2.trim()
        : typeof stewards?.[1] === "string"
          ? stewards[1].trim()
          : "",
    steward3:
      typeof o.steward3 === "string"
        ? o.steward3.trim()
        : typeof stewards?.[2] === "string"
          ? stewards[2].trim()
          : "",
  };
}

export function eventStewardsHaveAny(
  off: EventOfficials | null | undefined,
): boolean {
  if (!off) return false;
  return Boolean(
    off.steward1.trim() || off.steward2.trim() || off.steward3.trim(),
  );
}

export function eventClerkHaveAny(
  off: Pick<EventOfficials, "clerkOfTheCourse"> | string | null | undefined,
): boolean {
  if (!off) return false;
  if (typeof off === "string") return Boolean(off.trim());
  return Boolean(off.clerkOfTheCourse.trim());
}

/** @deprecated use eventStewardsHaveAny / eventClerkHaveAny */
export function eventOfficialsHaveAny(
  off: EventOfficials | null | undefined,
): boolean {
  if (!off) return false;
  return eventClerkHaveAny(off) || eventStewardsHaveAny(off);
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function printOfficialsFooterCss(): string {
  return `
  .officials-footer { display: flex; justify-content: space-between; align-items: flex-start; gap: 6mm; margin: 7mm 4% 0; font-size: 9pt; font-weight: 700; line-height: 1.3; color: #111; }
  .officials-footer .off-col { flex: 1 1 0; min-width: 0; text-align: center; }
  .officials-footer .off-name { margin: 0; min-height: 1.2em; }
  .officials-footer .off-role { margin: 1mm 0 0; font-size: 8pt; font-weight: 600; color: #333; }
  .coc-footer { display: flex; justify-content: flex-start; align-items: flex-end; margin: 8mm 18% 0; font-size: 10pt; font-weight: 700; line-height: 1.35; color: #111; }
  .coc-footer .coc-name, .coc-footer .coc-role { margin: 0; }
  .coc-footer .coc-role { font-size: 9pt; font-weight: 600; color: #333; }
  `;
}

/**
 * Official Final Results only: three stewards.
 * First = President of the Stewards; other two = Steward.
 */
export function buildStewardsFooterHtml(off: EventOfficials): string {
  if (!eventStewardsHaveAny(off)) return "";
  const cols: Array<{ name: string; role: string }> = [
    { name: off.steward1.trim(), role: "President of the Stewards" },
    { name: off.steward2.trim(), role: "Steward" },
    { name: off.steward3.trim(), role: "Steward" },
  ];
  return `<div class="officials-footer">${cols
    .map(
      (c) => `<div class="off-col">
    <p class="off-name">${escapeHtml(c.name || "\u00a0")}</p>
    <p class="off-role">${escapeHtml(c.role)}</p>
  </div>`,
    )
    .join("")}</div>`;
}

/** All other prints: Clerk of the Course only. */
export function buildClerkOfTheCourseFooterHtml(name: string): string {
  const n = name.trim();
  if (!n) return "";
  return `<div class="coc-footer">
  <div>
    <p class="coc-name">${escapeHtml(n)}</p>
    <p class="coc-role">Clerk of the Course</p>
  </div>
</div>`;
}

/** @deprecated prefer buildStewardsFooterHtml for finals */
export function buildOfficialsFooterHtml(off: EventOfficials): string {
  return buildStewardsFooterHtml(off);
}

/** Inject stewards footer (Official Final). */
export function injectStewardsFooter(
  html: string,
  off: EventOfficials | null | undefined,
): string {
  if (!eventStewardsHaveAny(off)) return html;
  return injectFooterBlock(html, printOfficialsFooterCss(), buildStewardsFooterHtml(off!));
}

/** Inject COC footer (non-final sheets). */
export function injectClerkOfTheCourseFooter(
  html: string,
  clerkName: string | null | undefined,
): string {
  const name = (clerkName ?? "").trim();
  if (!name) return html;
  return injectFooterBlock(
    html,
    printOfficialsFooterCss(),
    buildClerkOfTheCourseFooterHtml(name),
  );
}

function injectFooterBlock(html: string, css: string, footer: string): string {
  if (!footer) return html;
  let out = html;
  if (out.includes("</style>")) {
    out = out.replace("</style>", `${css}</style>`);
  } else if (out.includes("</head>")) {
    out = out.replace("</head>", `<style>${css}</style></head>`);
  }
  if (/<\/div>\s*<\/body>/i.test(out)) {
    out = out.replace(/<\/div>\s*<\/body>/i, `${footer}</div></body>`);
  } else if (/<\/body>/i.test(out)) {
    out = out.replace(/<\/body>/i, `${footer}</body>`);
  } else {
    out += footer;
  }
  return out;
}

/** Inject officials CSS + stewards footer into a full print HTML document. */
export function injectOfficialsFooter(
  html: string,
  off: EventOfficials | null | undefined,
): string {
  return injectStewardsFooter(html, off);
}
