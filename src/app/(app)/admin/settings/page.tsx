"use client";

import { useEffect, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

type MeetingSettings = Record<string, number | string>;

/** The 회의 fields with the admin ranges (same as MEETING_SETTING_LIMITS on the server, which enforces them). */
const MEETING_FIELDS: { key: string; label: string; min: number; max: number; hint?: string }[] = [
  { key: "maxMinutes", label: "기본 녹음 시간(분)", min: 10, max: 180 },
  { key: "extendMinutes", label: "연장 단위(분)", min: 5, max: 60 },
  { key: "warnBeforeMinutes", label: "종료 예고(분 전)", min: 1, max: 15 },
  { key: "hardCapMinutes", label: "최대 녹음 시간(분)", min: 60, max: 600 },
  { key: "maxConcurrent", label: "동시 녹음 수", min: 1, max: 6 },
  { key: "monthlyMinutesPerUser", label: "1인 월 회의 시간(분)", min: 0, max: 100000, hint: "0이면 제한 없음" },
  { key: "interimMinutes", label: "중간 정리 주기(분)", min: 1, max: 30 },
  { key: "uploadMaxMinutes", label: "업로드 최대 길이(분)", min: 10, max: 600 },
];
const MB = 1024 * 1024;
const GB = 1024 * MB;
const STT_MODELS = ["large-v3-turbo", "large-v3"];

const errorText = async (res: Response) =>
  ((await res.json().catch(() => ({}))) as { message?: string }).message ?? "저장하지 못했습니다";

export default function AdminSettingsPage() {
  const [limit, setLimit] = useState("");
  const [msg, setMsg] = useState("");
  const [quotaGb, setQuotaGb] = useState("");
  const [quotaMsg, setQuotaMsg] = useState("");
  // null: meetings are off (the API sends no `meeting` block) → no 회의 section
  const [meeting, setMeeting] = useState<Record<string, string> | null>(null);
  // the values as last loaded / saved: only changed fields are sent, so a stored value outside the admin range
  // (e.g. the e2e seed's maxConcurrent 10) never blocks saving another field
  const [savedMeeting, setSavedMeeting] = useState<Record<string, string> | null>(null);
  const [meetingMsg, setMeetingMsg] = useState("");

  useEffect(() => {
    fetch("/api/admin/settings")
      .then((r) => r.json())
      .then((b: { aiMonthlyLimit?: number; storageQuotaBytes?: number; meeting?: MeetingSettings }) => {
        setLimit(String(b.aiMonthlyLimit ?? ""));
        if (b.storageQuotaBytes) setQuotaGb(String(Math.round((b.storageQuotaBytes / GB) * 10) / 10));
        if (b.meeting) {
          setMeeting(toForm(b.meeting));
          setSavedMeeting(toForm(b.meeting));
        }
      });
  }, []);

  async function save(e: FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ aiMonthlyLimit: Number(limit) }),
    });
    setMsg(res.ok ? "저장했습니다" : await errorText(res));
  }

  async function saveQuota(e: FormEvent) {
    e.preventDefault();
    const res = await fetch("/api/admin/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ storageQuotaBytes: Math.round(Number(quotaGb) * GB) }),
    });
    setQuotaMsg(res.ok ? "저장했습니다" : await errorText(res));
  }

  async function saveMeeting(e: FormEvent) {
    e.preventDefault();
    if (!meeting) return;
    const changed = (k: string) => meeting[k] !== savedMeeting?.[k];
    const body: MeetingSettings = {};
    if (changed("sttModel")) body.sttModel = meeting.sttModel;
    for (const f of MEETING_FIELDS) if (changed(f.key)) body[f.key] = Number(meeting[f.key]);
    if (changed("uploadMaxMb")) body.uploadMaxBytes = Math.round(Number(meeting.uploadMaxMb) * MB);
    if (!Object.keys(body).length) return setMeetingMsg("바뀐 값이 없습니다");
    const res = await fetch("/api/admin/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ meeting: body }),
    });
    if (res.ok) {
      const b = (await res.json()) as { meeting?: MeetingSettings };
      if (b.meeting) {
        setMeeting(toForm(b.meeting));
        setSavedMeeting(toForm(b.meeting));
      }
      setMeetingMsg("저장했습니다");
    } else setMeetingMsg(await errorText(res));
  }

  return (
    <section className="space-y-5">
      <div>
        <h1 className="text-[1.75rem]">설정</h1>
        <p className="mt-1 text-muted-foreground">서비스 전체에 적용되는 값이에요.</p>
      </div>
      <Card className="max-w-xl p-5">
        <form onSubmit={save} className="flex flex-wrap items-end gap-3">
          <label className="min-w-48 flex-1 space-y-1.5">
            <span className="text-sm font-medium">AI 월 사용 한도(회)</span>
            <Input name="aiMonthlyLimit" type="number" min={0} value={limit} onChange={(e) => setLimit(e.target.value)} />
          </label>
          <Button type="submit">저장</Button>
        </form>
        {msg && (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            {msg}
          </p>
        )}
      </Card>
      <Card className="max-w-xl p-5">
        <form onSubmit={saveQuota} className="flex flex-wrap items-end gap-3">
          <label className="min-w-48 flex-1 space-y-1.5">
            <span className="text-sm font-medium">프로젝트당 저장 공간(GB)</span>
            <Input name="storageQuotaGb" type="number" min={0.1} max={100} step={0.1} value={quotaGb} onChange={(e) => setQuotaGb(e.target.value)} />
            <span className="block text-xs text-muted-foreground">0.1~100 · 회의 자료 원본·회의록·노드 첨부에 쓰여요</span>
          </label>
          <Button type="submit">저장</Button>
        </form>
        {quotaMsg && (
          <p role="status" className="mt-3 text-sm text-muted-foreground">
            {quotaMsg}
          </p>
        )}
      </Card>
      {meeting && (
        <Card className="max-w-xl p-5" data-testid="meeting-settings">
          <h2 className="text-base">회의</h2>
          <form onSubmit={saveMeeting} className="mt-3 grid gap-3 sm:grid-cols-2">
            {MEETING_FIELDS.map((f) => (
              <label key={f.key} className="space-y-1.5">
                <span className="text-sm font-medium">{f.label}</span>
                <Input
                  name={f.key}
                  type="number"
                  step={1}
                  value={meeting[f.key]}
                  onChange={(e) => setMeeting({ ...meeting, [f.key]: e.target.value })}
                />
                <span className="block text-xs text-muted-foreground">
                  {f.min}~{f.max}
                  {f.hint ? ` · ${f.hint}` : ""}
                </span>
              </label>
            ))}
            <label className="space-y-1.5">
              <span className="text-sm font-medium">업로드 최대 크기(MB)</span>
              <Input
                name="uploadMaxMb"
                type="number"
                step={1}
                value={meeting.uploadMaxMb}
                onChange={(e) => setMeeting({ ...meeting, uploadMaxMb: e.target.value })}
              />
              <span className="block text-xs text-muted-foreground">10~4096</span>
            </label>
            <label className="space-y-1.5">
              <span className="text-sm font-medium">음성 인식 모델</span>
              <select
                name="sttModel"
                className="h-11 w-full rounded-control border border-input bg-card px-3 text-[0.9375rem] focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/25 focus-visible:outline-none"
                value={meeting.sttModel}
                onChange={(e) => setMeeting({ ...meeting, sttModel: e.target.value })}
              >
                {STT_MODELS.map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
            <div className="sm:col-span-2">
              <Button type="submit">회의 설정 저장</Button>
            </div>
          </form>
          {meetingMsg && (
            <p role="status" data-testid="meeting-settings-status" className="mt-3 text-sm text-muted-foreground">
              {meetingMsg}
            </p>
          )}
        </Card>
      )}
    </section>
  );
}

function toForm(s: MeetingSettings): Record<string, string> {
  const out: Record<string, string> = { sttModel: String(s.sttModel) };
  for (const f of MEETING_FIELDS) out[f.key] = String(s[f.key] ?? "");
  out.uploadMaxMb = String(Math.round(Number(s.uploadMaxBytes) / MB));
  return out;
}
