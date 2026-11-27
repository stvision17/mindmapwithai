import { describe, expect, it } from "vitest";
import { can, canCreateMapInProject, resolveMapAccess } from "@/server/authz/permissions";

const r = (isAdmin: boolean, projectRole: "owner" | "editor" | "viewer" | null, mapRole: "editor" | "viewer" | null) =>
  resolveMapAccess({ isAdmin, projectRole, mapRole });

describe("resolveMapAccess", () => {
  it("takes the highest level and keeps the sources", () => {
    expect(r(false, "viewer", "editor")?.level).toBe("editor");
    expect(r(false, "editor", "viewer")?.level).toBe("editor");
    expect(r(false, "viewer", "editor")).toMatchObject({ projectRole: "viewer", mapRole: "editor", isAdmin: false });
  });
  it("null when nothing grants access; admin alone is admin", () => {
    expect(r(false, null, null)).toBeNull();
    expect(r(true, null, null)?.level).toBe("admin");
  });
});

describe("can", () => {
  it("null access can do nothing", () => {
    expect(can(null, "view")).toBe(false);
  });
  it("viewer can comment but not edit", () => {
    const a = r(false, "viewer", null);
    expect(can(a, "view")).toBe(true);
    expect(can(a, "comment")).toBe(true);
    expect(can(a, "edit")).toBe(false);
  });
  it("project editor cannot invite but can delete/move", () => {
    const a = r(false, "editor", null);
    expect(can(a, "invite")).toBe(false);
    expect(can(a, "manageProject")).toBe(false);
    expect(can(a, "deleteMap")).toBe(true);
    expect(can(a, "moveMap")).toBe(true);
  });
  it("map-only editor can edit but not delete or move", () => {
    const a = r(false, null, "editor");
    expect(can(a, "edit")).toBe(true);
    expect(can(a, "deleteMap")).toBe(false);
    expect(can(a, "moveMap")).toBe(false);
    expect(can(a, "invite")).toBe(false);
  });
  it("owner and admin can invite/manage", () => {
    expect(can(r(false, "owner", null), "invite")).toBe(true);
    expect(can(r(true, null, null), "manageProject")).toBe(true);
    expect(can(r(true, null, null), "deleteMap")).toBe(true);
  });
  it("canCreateMapInProject", () => {
    expect(canCreateMapInProject(false, null)).toBe(false);
    expect(canCreateMapInProject(false, "viewer")).toBe(false);
    expect(canCreateMapInProject(false, "editor")).toBe(true);
    expect(canCreateMapInProject(true, null)).toBe(true);
  });
});
