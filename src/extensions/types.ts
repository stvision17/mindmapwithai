import type { ComponentType, ReactNode } from "react";
import type { SessionUser } from "@/server/auth/session";
import type { NodeFile } from "@/lib/mindmap/doc";

/**
 * Slots where shared screens show external-storage features (spec 2026-12-17-public-private-split, 4.4b).
 * The build fills them in src/extensions/{flags.ts,client.tsx,server.tsx}; shared code only imports those three.
 */

/** 「자료 올리기」 row of a meeting: extra import buttons. `send` is the panel's own request helper. */
export interface MaterialImportProps {
  meetingId: string;
  disabled: boolean;
  onStart(): void;
  send(url: string, init: RequestInit, fallback: string): Promise<void>;
}

/** 「파일 첨부」 of a node: extra import buttons. */
export interface AttachmentImportProps {
  mapId: string;
  disabled: boolean;
  setBusy(busy: boolean): void;
  setErr(message: string | null): void;
  onSave(file: NodeFile): void;
}

/** Saved-minutes row of a final report: extra save targets. */
export interface ReportSaveProps {
  meetingId: string;
  format: string;
  busy: boolean;
  setBusy(busy: boolean): void;
  setError(message: string): void;
  /** Shows a notice under the saved-minutes row (null clears it). */
  setNotice(notice: ReactNode | null): void;
}

export interface ClientExtensions {
  MaterialImport: ComponentType<MaterialImportProps>[];
  AttachmentImport: ComponentType<AttachmentImportProps>[];
  ReportSave: ComponentType<ReportSaveProps>[];
}

/** No React here: server code (meetings service, tsx runtime) reads it. */
export interface ExtensionFlags {
  /** True when an external storage connector is configured (the slots then render). */
  storageEnabled(): boolean;
}

/** Server components for whole sections; each renders nothing when it does not apply. */
export interface ServerExtensions {
  ProjectStorageNote(props: { me: SessionUser; projectId: string }): Promise<ReactNode>;
  ProjectStorageCard(props: { me: SessionUser; projectId: string; error: string | null }): Promise<ReactNode>;
  PersonalStorage(props: { me: SessionUser; error: string | null }): Promise<ReactNode>;
}
