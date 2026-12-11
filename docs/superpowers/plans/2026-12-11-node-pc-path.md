# 맵 항목 PC 경로 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 항목에 PC 경로(`path`)를 적고, 누르면 경로 글자를 클립보드에 복사한다.
**Architecture:** Yjs 노드 맵에 선택 키 `path`(layout처럼 새 노드엔 없음). 편집은 NodeToolbar 링크 칸, 표시는 MindNode 폴더 아이콘, 복사는 EditorActions.copyPath → MapEditor toast.
**Tech Stack:** Next.js, Yjs, vitest, Playwright.
**Spec:** docs/superpowers/specs/2026-12-11-node-pc-path-design.md

## Global Constraints
- 저장 전 `trim()` 후 줄바꿈 제거, 최대 500자, 빈 값은 null.
- 안내 문구: 「경로를 복사했어요」 / 「경로를 복사하지 못했어요」. 입력 라벨 「PC 경로」.
- PDF·내보내기·AI에는 넣지 않음.

## Review Focus
- 줄바꿈이 섞인 붙여넣기 → 한 줄로 저장 (Task 1 cleanPath test).
- 501자 이상 → 500자로 잘림 (Task 1 test).
- 회의 AI가 경로만 있는 항목을 지움 → hasContent가 path를 셈 (Task 1 map-complete test).
- 경로 아이콘 클릭이 노드 선택·드래그를 일으킴 → stopPropagation (Task 2 e2e).
- 보기 전용 맵에서도 복사는 됨, 편집 칸은 없음 (Task 2, 기존 toolbar 규칙 그대로).

### Task 1: 데이터 — `path` 키
**Files:** `src/lib/mindmap/doc.ts`, `src/lib/mindmap/links.ts`, `src/components/mindmap/flowNodes.ts`, `src/components/mindmap/nodeVisuals.ts`, `src/lib/mindmap/nodeMetrics.ts`, `src/server/meetings/map-complete.ts`, NodeData 픽스처(tests/unit/*, report-export.ts); Test: `tests/unit/mindmap-doc.test.ts`, `tests/unit/map-complete.test.ts`
**Produces:** `NodeData.path: string | null`; `cleanPath(raw: string): string | null` in links.ts; `NODE_EXTRA.path`.
- [ ] 실패 테스트: `cleanPath("  \\\\NAS\\a\r\nb ")` → `"\\\\NAS\\a b"`; `cleanPath("   ")` → null; 600자 → 길이 500. 새 노드에 path 키 없음, getTree가 path null, updateNode({path}) 반영, 숫자 path는 null로 읽음. map-complete: path만 있는 항목은 내용 있음.
- [ ] 구현 후 vitest 통과, tsc 통과, 커밋.

### Task 2: 화면 — 입력, 아이콘, 복사
**Files:** `NodeToolbar.tsx`(LinkEditor 아래 PathEditor, 같은 「링크」 섹션), `MindNode.tsx`(FolderOpen 아이콘 버튼 aria-label 「경로 복사」, title=경로), `editorContext.ts`(`copyPath(path: string): void`), `MapEditor.tsx`(navigator.clipboard.writeText → toast); Test: `tests/e2e/node-path.spec.ts`
- [ ] e2e: 경로 저장 → 아이콘 보임 → 클릭 → 클립보드 내용 일치(권한 grant) + 「경로를 복사했어요」 → 노드 선택 상태 변화 없음. 경로 빼기 → 아이콘 사라짐.
- [ ] 통과 확인, 커밋.
