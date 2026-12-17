// Which storage buttons this build shows.
import { DriveAttachmentImport } from "./google/AttachmentImport";
import { DriveMaterialImport } from "./google/MaterialImport";
import { DriveReportSave } from "./google/ReportSave";
import type { ClientExtensions } from "./types";

export const clientExtensions: ClientExtensions = {
  MaterialImport: [DriveMaterialImport],
  AttachmentImport: [DriveAttachmentImport],
  ReportSave: [DriveReportSave],
};
