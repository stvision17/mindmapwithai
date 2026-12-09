import { afterEach, beforeEach, describe, expect, it } from "vitest";
import MeetingsPage from "@/app/(app)/meetings/page";
import NewMeetingPage from "@/app/(app)/meetings/new/page";
import MeetingPage from "@/app/(app)/meetings/[id]/page";

const saved = { fake: process.env.STT_FAKE, on: process.env.MEETINGS_ENABLED };
beforeEach(() => {
  delete process.env.STT_FAKE;
  delete process.env.MEETINGS_ENABLED;
});
afterEach(() => {
  for (const [k, v] of [["STT_FAKE", saved.fake], ["MEETINGS_ENABLED", saved.on]] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** notFound() throws Next's 404 error (digest NEXT_HTTP_ERROR_FALLBACK;404) before the session is read. */
async function digestOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return String((e as { digest?: string }).digest ?? (e as Error).message);
  }
  return "rendered";
}

describe("meetings pages when meetings are disabled", () => {
  it("the list still redirects: /meetings to /maps, ?project=X to the project page", async () => {
    const id = "6e0379fe-506b-4280-814f-08bdbf20947a";
    const list = (q: Record<string, string>) => digestOf(MeetingsPage({ params: Promise.resolve({}), searchParams: Promise.resolve(q) } as never));
    expect(await list({})).toMatch(/^NEXT_REDIRECT;replace;\/maps;/);
    expect(await list({ project: id })).toMatch(new RegExp(`^NEXT_REDIRECT;replace;/projects/${id};`));
  });

  it("new and detail call notFound() first", async () => {
    const sp = Promise.resolve({});
    expect(await digestOf(NewMeetingPage({ params: Promise.resolve({}), searchParams: sp } as never))).toMatch(/404/);
    expect(await digestOf(MeetingPage({ params: Promise.resolve({ id: "x" }), searchParams: sp } as never))).toMatch(/404/);
  });
});
