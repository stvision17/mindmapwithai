"use client";

import { useState } from "react";
import { HardDrive, LoaderCircle } from "lucide-react";
import { cn } from "@/lib/utils";

/** The bits of Google's Picker this button uses (loaded at run time from apis.google.com). */
type PickerData = { action: string; docs?: { id: string; name: string }[] };
interface Builder {
  addView(v: unknown): Builder;
  setOAuthToken(t: string): Builder;
  setDeveloperKey(k: string): Builder;
  setAppId(a: string): Builder;
  setLocale(l: string): Builder;
  setCallback(cb: (d: PickerData) => void): Builder;
  build(): { setVisible(v: boolean): void };
}
type GooglePicker = {
  picker: {
    Action: { PICKED: string; CANCEL: string };
    DocsView: new () => { setIncludeFolders(v: boolean): unknown; setMimeTypes(m: string): unknown };
    PickerBuilder: new () => Builder;
  };
};
type Gapi = { load(name: string, cb: () => void): void };

let loading: Promise<GooglePicker> | null = null;
function loadPicker(): Promise<GooglePicker> {
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://apis.google.com/js/api.js";
    s.async = true;
    s.onload = () => (window as unknown as { gapi: Gapi }).gapi.load("picker", () => resolve((window as unknown as { google: GooglePicker }).google));
    s.onerror = () => {
      loading = null;
      reject(new Error("picker"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

/**
 * 「내 드라이브에서」: opens Google's file picker on my own drive (one file) and hands the picked file id to `onPick`.
 * Errors (not connected, no permission) come from /api/storage/google/token in plain words.
 */
export function DrivePickerButton({
  label = "내 드라이브에서",
  mimeTypes,
  onPick,
  className,
  disabled,
}: {
  label?: string;
  mimeTypes?: string[];
  onPick: (fileId: string, name: string) => void | Promise<void>;
  className?: string;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function open() {
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/storage/google/token");
      const body = (await res.json().catch(() => ({}))) as { accessToken?: string; apiKey?: string; appId?: string; message?: string };
      if (!res.ok || !body.accessToken) return setError(body.message ?? "구글 드라이브를 열지 못했어요");
      const google = await loadPicker();
      const view = new google.picker.DocsView();
      view.setIncludeFolders(false);
      if (mimeTypes?.length) view.setMimeTypes(mimeTypes.join(","));
      new google.picker.PickerBuilder()
        .addView(view)
        .setOAuthToken(body.accessToken)
        .setDeveloperKey(body.apiKey!)
        .setAppId(body.appId!)
        .setLocale("ko")
        .setCallback((d) => {
          const doc = d.action === google.picker.Action.PICKED ? d.docs?.[0] : undefined;
          if (doc) void onPick(doc.id, doc.name);
        })
        .build()
        .setVisible(true);
    } catch {
      setError("구글 드라이브를 열지 못했어요");
    } finally {
      setBusy(false);
    }
  }

  return (
    <span className="inline-flex flex-col">
      <button
        type="button"
        disabled={busy || disabled}
        onClick={open}
        className={cn("inline-flex h-11 cursor-pointer items-center gap-2 rounded-control border border-border px-3 text-sm hover:bg-muted disabled:opacity-50", className)}
      >
        {busy ? <LoaderCircle aria-hidden className="size-4 animate-spin" /> : <HardDrive aria-hidden className="size-4" />}
        {label}
      </button>
      {error && (
        <span role="alert" className="mt-1 text-sm text-destructive">
          {error}
        </span>
      )}
    </span>
  );
}
