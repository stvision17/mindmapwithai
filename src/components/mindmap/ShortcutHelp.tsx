"use client";

import { useEffect, useRef } from "react";
import { Keyboard, X } from "lucide-react";

type Row = { keys: string[][]; label: string };

/** Every editor shortcut. Each inner array is one combination; alternatives are listed side by side. */
const GROUPS: { title: string; rows: Row[] }[] = [
  {
    title: "만들기와 고치기",
    rows: [
      { keys: [["Space"]], label: "자식 노드 추가 (바로 입력)" },
      { keys: [["Tab"]], label: "형제 노드 추가 (중심 주제에서는 자식)" },
      { keys: [["Enter"], ["F2"]], label: "글 고치기 (전체 선택된 채로 열려요)" },
      { keys: [["Enter"]], label: "입력 중: 저장 — 비워 두면 노드가 지워져요" },
      { keys: [["Shift", "Enter"]], label: "입력 중: 줄 바꿈" },
      { keys: [["Esc"]], label: "입력 중: 취소 (새 노드는 없어져요)" },
      { keys: [["Delete"], ["Backspace"]], label: "노드 삭제 (고른 노드 모두)" },
      { keys: [["Ctrl", "Z"]], label: "실행 취소" },
      { keys: [["Ctrl", "Y"], ["Ctrl", "Shift", "Z"]], label: "다시 실행" },
    ],
  },
  {
    title: "이동과 정리",
    rows: [
      { keys: [["↑"], ["↓"]], label: "같은 레벨에서 위아래 노드 고르기" },
      { keys: [["←"], ["→"]], label: "레벨 이동: 가지가 자라는 쪽은 하위, 반대쪽은 상위" },
      { keys: [["Alt", "↑"], ["Alt", "↓"]], label: "형제 사이에서 위아래로 옮기기" },
      { keys: [["Shift", "Tab"]], label: "한 단계 밖으로 빼기 (부모의 다음 형제로)" },
      { keys: [["/"]], label: "하위 가지 접기 / 펼치기" },
      { keys: [["Esc"]], label: "선택 해제 · 열린 패널 닫기" },
    ],
  },
  {
    title: "여러 노드 고르기",
    rows: [
      { keys: [["Ctrl", "클릭"]], label: "노드를 하나씩 더하거나 빼기" },
      { keys: [["Shift", "드래그"]], label: "빈 곳을 끌어 상자 안의 노드 고르기" },
      { keys: [["선택 모드"]], label: "터치: 버튼을 켜고 노드를 탭해서 고르기" },
    ],
  },
  {
    title: "AI와 댓글",
    rows: [
      { keys: [["Q"], ["Ctrl", "Q"]], label: "AI 가지 늘리기" },
      { keys: [["W"]], label: "AI 가지 정리하기" },
      { keys: [["E"], ["Ctrl", "E"]], label: "AI 가지 줄이기" },
      { keys: [["Enter"]], label: "AI 창: 실행, 결과가 나오면 한 번 더 눌러 적용" },
      { keys: [["1–5"]], label: "AI 검색 창: 분류 고르기 (1 뉴스 · 2 논문 · 3 블로그 · 4 SNS · 5 ALL)" },
      { keys: [["C"]], label: "댓글 쓰기" },
      { keys: [["?"]], label: "이 도움말" },
    ],
  },
];

/** Shortcut help (`?` or the header's ? button). Keys typed inside never reach the editor. */
export function ShortcutHelp({ onClose }: { onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus({ preventScroll: true });
  }, []);

  return (
    <div
      className="fixed inset-0 z-50 grid place-items-end bg-foreground/25 p-0 sm:place-items-center sm:p-4"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby="shortcut-help-title"
        tabIndex={-1}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape" || (e.key === "?" && !e.repeat)) {
            e.preventDefault();
            onClose();
          }
        }}
        className="flex max-h-[85dvh] w-full flex-col rounded-t-2xl border border-border bg-popover text-popover-foreground shadow-raised outline-none animate-in duration-200 slide-in-from-bottom sm:max-w-lg sm:rounded-2xl sm:zoom-in-95"
      >
        <div className="flex h-14 shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-4">
          <Keyboard aria-hidden className="size-5 text-primary" />
          <h2 id="shortcut-help-title" className="min-w-0 flex-1 truncate text-base">
            단축키
          </h2>
          <button
            type="button"
            aria-label="단축키 닫기"
            onClick={onClose}
            className="grid size-11 cursor-pointer place-items-center rounded-control text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <X aria-hidden className="size-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {GROUPS.map((g) => (
            <section key={g.title} className="mb-4 last:mb-1">
              <h3 className="mb-1.5 text-sm font-semibold text-muted-foreground">{g.title}</h3>
              <dl className="divide-y divide-border rounded-xl border border-border bg-card">
                {g.rows.map((r) => (
                  <div key={r.label} className="flex min-h-11 items-center gap-3 px-3 py-1.5">
                    <dt className="flex shrink-0 flex-wrap items-center gap-1">
                      {r.keys.map((combo, i) => (
                        <span key={i} className="inline-flex items-center gap-0.5">
                          {i > 0 && <span className="mx-0.5 text-xs text-muted-foreground">또는</span>}
                          {combo.map((k) => (
                            <kbd
                              key={k}
                              className="min-w-6 rounded border border-border bg-muted px-1.5 py-px text-center font-sans text-xs font-semibold text-foreground"
                            >
                              {k}
                            </kbd>
                          ))}
                        </span>
                      ))}
                    </dt>
                    <dd className="min-w-0 flex-1 text-right text-[0.9375rem]">{r.label}</dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
          <p className="text-xs text-muted-foreground">
            한글 입력 상태에서도 그대로 써요. Q·W·E는 미리보기 창만 열고, Enter나 「실행」을 눌러야 AI가 시작해요.
          </p>
        </div>
      </div>
    </div>
  );
}
