import { headers } from "next/headers";
import { extensionFlags } from "@/extensions/flags";
import type { Metadata } from "next";
import { requireUser } from "@/server/auth/session";
import { getRuntime } from "@/server/runtime";
import { can } from "@/server/authz/permissions";
import { getFeatures } from "@/server/authz/features";
import { getMapSummary } from "@/server/services/maps";
import { isMapId } from "@/server/uploads/images";
import { MapEditor } from "@/components/mindmap/MapEditor";
import { NoAccess } from "@/components/mindmap/NoAccess";

export const dynamic = "force-dynamic";

async function load(mapId: string) {
  const me = await requireUser(await headers());
  const m = isMapId(mapId) ? await getMapSummary(getRuntime().db, me.id, mapId) : null;
  return { me, m };
}

export async function generateMetadata({ params }: PageProps<"/maps/[mapId]">): Promise<Metadata> {
  const { m } = await load((await params).mapId).catch(() => ({ m: null }));
  return { title: m?.title ?? "맵" };
}

export default async function MapPage({ params }: PageProps<"/maps/[mapId]">) {
  const { mapId } = await params;
  const { me, m } = await load(mapId);
  if (!m) return <NoAccess />;
  const { ai, search, meeting, storage } = await getFeatures(getRuntime().db, me.id);
  return (
    <MapEditor
      key={mapId}
      mapId={mapId}
      title={m.title}
      projectName={m.projectName}
      backHref={m.isPersonal ? "/" : `/projects/${m.projectId}`}
      initialReadOnly={!can(m.access, "edit")}
      me={{ id: me.id, nickname: me.nickname, username: me.username }}
      canModerate={m.access.isAdmin || m.access.projectRole === "owner"}
      isAdmin={me.role === "admin"}
      features={{ ai, search, meeting, storage }}
      storageEnabled={extensionFlags.storageEnabled()}
    />
  );
}
