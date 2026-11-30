"use client";

import { useEffect, useId, useState } from "react";
import {
  RALLY_SERIES_OPTIONS,
  type RallySeries,
} from "@/lib/rally/dual-series";
import {
  isValidPrintDate,
  isValidPrintTime,
  normalizePrintDate,
  normalizePrintTime,
  nowPrintDateTime,
  PRINT_SIGNATURE_TITLE,
} from "@/lib/rally/print-signature";
import {
  resolvePrintSignaturePrompt,
  subscribePrintSignaturePrompt,
  type PrintSignaturePromptMode,
} from "@/lib/rally/print-signature-prompt";

type StewardPreview = {
  steward1: string;
  steward2: string;
  steward3: string;
};

const STEWARD_ROLES = [
  "President of the Stewards",
  "Steward",
  "Steward",
] as const;

export function PrintSignatureHost() {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const [dualSeries, setDualSeries] = useState(false);
  const [mode, setMode] = useState<PrintSignaturePromptMode>("clerk");
  const [clerkName, setClerkName] = useState("");
  const [stewards, setStewards] = useState<StewardPreview>({
    steward1: "",
    steward2: "",
    steward3: "",
  });
  const [series, setSeries] = useState<RallySeries>("merc");
  const [subject, setSubject] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    return subscribePrintSignaturePrompt((nextOpen, options) => {
      if (nextOpen) {
        const now = nowPrintDateTime();
        setDualSeries(options.dualSeries === true);
        setMode(options.mode === "stewards" ? "stewards" : "clerk");
        setClerkName((options.clerkOfTheCourse ?? "").trim());
        setStewards({
          steward1: (options.stewards?.steward1 ?? "").trim(),
          steward2: (options.stewards?.steward2 ?? "").trim(),
          steward3: (options.stewards?.steward3 ?? "").trim(),
        });
        setSeries("merc");
        setSubject((options.defaultSubject ?? "").trim());
        setDate(now.date);
        setTime(now.time);
        setError("");
        setOpen(true);
      } else {
        setOpen(false);
      }
    });
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        resolvePrintSignaturePrompt({ action: "cancel" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  if (!open) return null;

  const isStewards = mode === "stewards";
  const stewardRows = [
    { name: stewards.steward1, role: STEWARD_ROLES[0] },
    { name: stewards.steward2, role: STEWARD_ROLES[1] },
    { name: stewards.steward3, role: STEWARD_ROLES[2] },
  ];

  function resolvedSubject(): string | null {
    const trimmed = subject.trim();
    if (!trimmed) {
      setError("Enter the print subject / title.");
      return null;
    }
    return trimmed;
  }

  function confirmYes() {
    const subj = resolvedSubject();
    if (!subj) return;
    if (!isStewards && !clerkName.trim()) {
      setError("Set Clerk of the Course in event Details first.");
      return;
    }
    if (!isValidPrintDate(date)) {
      setError("Date must be DD/MM/YYYY.");
      return;
    }
    if (!isValidPrintTime(time)) {
      setError("Time must be HH:MM.");
      return;
    }
    const normalizedDate = normalizePrintDate(date);
    const normalizedTime = normalizePrintTime(time);
    resolvePrintSignaturePrompt({
      action: "sign",
      subject: subj,
      series: dualSeries ? series : null,
      signature: {
        name: isStewards ? "" : clerkName.trim(),
        title: isStewards ? "" : PRINT_SIGNATURE_TITLE,
        date: normalizedDate,
        time: normalizedTime,
      },
    });
  }

  function confirmNo() {
    const subj = resolvedSubject();
    if (!subj) return;
    resolvePrintSignaturePrompt({
      action: "skip",
      subject: subj,
      series: dualSeries ? series : null,
    });
  }

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/45 p-4 backdrop-blur-[1px]"
      role="presentation"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) {
          resolvePrintSignaturePrompt({ action: "cancel" });
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-lg rounded-xl border border-zinc-200 bg-white p-5 shadow-xl dark:border-zinc-700 dark:bg-zinc-900"
      >
        <h2
          id={titleId}
          className="text-base font-semibold text-zinc-900 dark:text-zinc-50"
        >
          Print options
        </h2>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">
          {isStewards ? (
            <>
              Edit the subject, date, and time
              {dualSeries ? " and choose MERC or LOCAL" : ""}. Stewards come
              from event Details. <strong>Yes</strong> adds stewards and
              date/time; <strong>No</strong> prints without them.
            </>
          ) : (
            <>
              Edit the subject
              {dualSeries ? ", choose MERC or LOCAL," : ""} and set date/time.
              Clerk of the Course comes from event Details.{" "}
              <strong>Yes</strong> adds the signature; <strong>No</strong>{" "}
              prints without a signature.
            </>
          )}
        </p>

        {dualSeries ? (
          <fieldset className="mt-5">
            <legend className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              Series
            </legend>
            <div className="mt-1.5 flex flex-wrap gap-2">
              {RALLY_SERIES_OPTIONS.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setSeries(opt.id)}
                  className={`rounded-lg px-4 py-2 text-sm font-semibold ${
                    series === opt.id
                      ? "bg-red-700 text-white dark:bg-red-600"
                      : "border border-zinc-300 bg-white text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-100 dark:hover:bg-zinc-800"
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </fieldset>
        ) : null}

        <label className="mt-5 block text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
          Subject
          <input
            autoFocus={!dualSeries}
            type="text"
            value={subject}
            onChange={(e) => setSubject(e.target.value)}
            placeholder="e.g. Stage Classification SS4 Ayios Epifanios 2"
            className="mt-1.5 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-900 outline-none focus:border-red-600 focus:ring-1 focus:ring-red-600 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-50"
          />
        </label>

        {isStewards ? (
          <div className="mt-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              Stewards
            </p>
            <div className="mt-1.5 grid gap-2 sm:grid-cols-3">
              {stewardRows.map((row, i) => (
                <div
                  key={row.role + i}
                  className="rounded-lg border border-dashed border-zinc-200 px-3 py-2 dark:border-zinc-700"
                >
                  <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                    {row.name || "—"}
                  </p>
                  <p className="mt-0.5 text-xs font-medium text-zinc-500 dark:text-zinc-400">
                    {row.role}
                  </p>
                </div>
              ))}
            </div>
            <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
              Edit names under Details if needed.
            </p>
          </div>
        ) : (
          <div className="mt-5">
            <p className="text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
              Signature
            </p>
            <div className="mt-1.5 rounded-lg border border-dashed border-zinc-200 px-3 py-2 dark:border-zinc-700">
              <p className="text-sm font-semibold text-zinc-900 dark:text-zinc-50">
                {clerkName || "—"}
              </p>
              <p className="mt-0.5 text-xs font-medium text-zinc-500 dark:text-zinc-400">
                {PRINT_SIGNATURE_TITLE}
              </p>
            </div>
            <p className="mt-1.5 text-xs text-zinc-500 dark:text-zinc-400">
              Edit the name under Details if needed.
            </p>
          </div>
        )}

        <div className="mt-5 grid gap-4 sm:grid-cols-2">
          <label className="block text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
            Date
            <input
              type="text"
              value={date}
              onChange={(e) => setDate(e.target.value)}
              placeholder="DD/MM/YYYY"
              inputMode="numeric"
              className="mt-1.5 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-900 outline-none focus:border-red-600 focus:ring-1 focus:ring-red-600 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-50"
            />
          </label>
          <label className="block text-xs font-semibold uppercase tracking-wide text-zinc-500 dark:text-zinc-400">
            Time
            <input
              type="text"
              value={time}
              onChange={(e) => setTime(e.target.value)}
              placeholder="HH:MM"
              inputMode="numeric"
              className="mt-1.5 w-full rounded-lg border border-zinc-300 bg-white px-3 py-2 text-sm font-medium text-zinc-900 outline-none focus:border-red-600 focus:ring-1 focus:ring-red-600 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-50"
            />
          </label>
        </div>

        {error ? (
          <p className="mt-3 text-sm text-red-700 dark:text-red-400" role="alert">
            {error}
          </p>
        ) : null}

        <div className="mt-6 flex flex-wrap justify-end gap-2">
          <button
            type="button"
            onClick={confirmNo}
            className="rounded-lg border border-zinc-300 bg-white px-4 py-2 text-sm font-semibold text-zinc-700 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-950 dark:text-zinc-200 dark:hover:bg-zinc-800"
          >
            No
          </button>
          <button
            type="button"
            onClick={confirmYes}
            className="rounded-lg bg-red-700 px-4 py-2 text-sm font-semibold text-white hover:bg-red-800 dark:bg-red-600 dark:hover:bg-red-500"
          >
            Yes
          </button>
        </div>
      </div>
    </div>
  );
}
