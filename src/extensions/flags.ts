// Which storage connectors this build has; no React here (server runtime reads it).
import { googleConfigured } from "@/server/storage/google";
import type { ExtensionFlags } from "./types";

export const extensionFlags: ExtensionFlags = { storageEnabled: googleConfigured };
