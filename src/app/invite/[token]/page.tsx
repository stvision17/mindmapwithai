import { AuthFrame } from "@/components/shell/AuthFrame";
import { InviteSignupForm } from "./form";

export default async function InvitePage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  return (
    <AuthFrame>
      <InviteSignupForm token={token} />
    </AuthFrame>
  );
}
