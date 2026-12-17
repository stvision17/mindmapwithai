import type { Brand } from "../types";

export const brand: Brand = {
  name: "Mind Map",
  description: "함께 그리는 마인드맵",
  loginHeadline: ["떠오른 생각을 펼치고,", "함께 정리해요."],
  loginTags: "회사 동료와도, 가족과도. 하나의 맵을 같이 그려요.",
  loginArt: { center: "우리의 생각", labels: ["회의 안건", "아이디어", "가족 여행", "일정", "숙제"] },
  company: null,
  mailPrefix: "[Mind Map] ",
  calendarName: "Mind Map 일정",
  exportAuthor: "Mind Map",
  driveFolder: "생각지도", // the folder name public installs already use
  exportPrimary: "#2f5bd3",
};
