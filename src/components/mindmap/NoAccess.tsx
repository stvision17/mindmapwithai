import Link from "next/link";
import { Lock } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";

/** Full-screen notice when the map can't be opened (no access, banned, deleted). */
export function NoAccess() {
  return (
    <div className="grid flex-1 place-items-center bg-background px-4 py-16">
      <div className="flex max-w-sm flex-col items-center text-center">
        <span aria-hidden className="grid size-16 place-items-center rounded-tile bg-muted text-muted-foreground">
          <Lock className="size-7" />
        </span>
        <h1 className="mt-5 text-xl">이 맵에 접근할 수 없습니다</h1>
        <p className="mt-2 text-muted-foreground">
          권한이 바뀌었거나 맵이 지워졌을 수 있어요. 계속 보려면 맵을 만든 사람에게 초대를 부탁해 주세요.
        </p>
        <Link href="/" className={buttonVariants({ variant: "outline", className: "mt-6" })}>
          대시보드로 가기
        </Link>
      </div>
    </div>
  );
}
