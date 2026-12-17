import Link from "next/link";
import { getRuntime } from "@/server/runtime";
import { Panel } from "@/components/ui/card";
import { StorageCard } from "@/components/projects/StorageCard";
import { StorageSection } from "@/app/(app)/settings/StorageSection";
import { googleConfigured } from "@/server/storage/google";
import { personalConnection } from "@/server/storage/connections";
import { projectStorage } from "@/server/storage/project";
import { getFeatures } from "@/server/authz/features";
import { featureOffMessage } from "@/lib/features";
import type { ServerExtensions } from "../types";

/** Google Drive sections (moved from the project and settings pages). */
export const driveServer: ServerExtensions = {
  async ProjectStorageNote({ me, projectId }) {
    const storage = await projectStorage(getRuntime().db, me, projectId);
    if (storage?.kind !== "google") return null;
    return (
      <Link
        href={`/projects/${projectId}/settings#storage`}
        className={storage.status === "broken" ? "text-sm text-destructive hover:underline" : "text-sm text-muted-foreground hover:underline"}
      >
        {storage.status === "broken" ? "저장소 연결이 끊겼어요 — 설정에서 다시 연결해 주세요" : `구글 드라이브에 저장 중 · ${storage.ownerNickname}님 계정`}
      </Link>
    );
  },

  async ProjectStorageCard({ me, projectId, error }) {
    const db = getRuntime().db;
    return (
      <StorageCard
        projectId={projectId}
        storage={await projectStorage(db, me, projectId)}
        googleEnabled={googleConfigured()}
        connectOff={featureOffMessage(await getFeatures(db, me.id), "storage")}
        error={error}
      />
    );
  },

  async PersonalStorage({ me, error }) {
    if (!googleConfigured()) return null;
    const db = getRuntime().db;
    const conn = await personalConnection(db, me.id);
    return (
      <Panel title="내 저장소">
        <StorageSection
          connection={conn ? { id: conn.id, email: conn.accountEmail, status: conn.status === "broken" ? "broken" : "ok" } : null}
          offReason={featureOffMessage(await getFeatures(db, me.id), "storage")}
          error={error}
        />
      </Panel>
    );
  },
};
