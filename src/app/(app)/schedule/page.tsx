import { CalendarDays } from "lucide-react";
import { Card } from "@/components/ui/card";
import { EmptyState } from "@/components/ui/empty";

export const metadata = { title: "일정" };

// Placeholder until the schedule table and calendar land.
export default function SchedulePage() {
  return (
    <div className="space-y-6">
      <header>
        <h1 className="text-[1.75rem]">일정</h1>
        <p className="mt-1 text-muted-foreground">프로젝트의 할 일과 마감일을 한곳에서 봐요.</p>
      </header>
      <Card>
        <EmptyState Icon={CalendarDays} title="일정 기능을 준비하고 있어요" className="py-14">
          곧 관리표와 달력으로 일정을 정리할 수 있어요.
        </EmptyState>
      </Card>
    </div>
  );
}
