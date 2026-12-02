import * as Y from "yjs";
import type { DB } from "@/server/db/client";
import { AppError } from "@/server/errors";
import { getTree } from "@/lib/mindmap/doc";
import type { CollabHandle } from "@/server/runtime";
import { getMapSummary } from "@/server/services/maps";
import { currentState } from "@/server/services/versions";
import { MAX_EXPORT_CHARS, MAX_EXPORT_NODES, countChars, countNodes } from "./common";
import { mapToMarkdown } from "./markdown";
import { mapToDocx } from "./docx";
import { mapToPptx } from "./pptx";
import { mapToHwpx } from "./hwpx";
import { mapToPdf } from "./pdf";

export { MAX_EXPORT_CHARS, MAX_EXPORT_NODES };
export type ExportFormat = "md" | "docx" | "pptx" | "hwpx" | "pdf";

const TYPES: Record<ExportFormat, string> = {
  md: "text/markdown; charset=utf-8",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  hwpx: "application/hwp+zip",
  pdf: "application/pdf",
};

export const isExportFormat = (f: unknown): f is ExportFormat => typeof f === "string" && Object.hasOwn(TYPES, f);

export type ExportResult = { filename: string; contentType: string; body: Buffer };

/** Builds a downloadable file of a map's current content (live state when open). Requires view access. */
export async function exportMap(
  db: DB,
  collab: CollabHandle | null,
  userId: string,
  mapId: string,
  format: ExportFormat,
): Promise<ExportResult> {
  if (!isExportFormat(format)) throw new AppError("VALIDATION", "지원하지 않는 형식입니다");
  const summary = await getMapSummary(db, userId, mapId);
  if (!summary) throw new AppError("NOT_FOUND", "맵을 찾을 수 없습니다");
  const state = await currentState(db, collab, mapId);
  if (!state) throw new AppError("NOT_FOUND", "맵 내용이 없습니다");
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  const tree = getTree(doc);
  if (countNodes(tree) > MAX_EXPORT_NODES) {
    throw new AppError("VALIDATION", `노드가 ${MAX_EXPORT_NODES}개를 넘어 내보낼 수 없습니다`);
  }
  if (countChars(tree) > MAX_EXPORT_CHARS) throw new AppError("VALIDATION", "맵 글이 너무 많아 내보낼 수 없어요");
  const title = summary.title;
  const body =
    format === "md"
      ? Buffer.from(mapToMarkdown(title, tree), "utf8")
      : format === "docx"
        ? await mapToDocx(title, tree)
        : format === "pptx"
          ? await mapToPptx(title, tree)
          : format === "pdf"
            ? await mapToPdf(title, tree)
            : await mapToHwpx(title, tree);
  return { filename: `${title}.${format}`, contentType: TYPES[format], body };
}
