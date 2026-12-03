import { connection } from "next/server";
import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { customEvalAccessAllowed } from "@/lib/custom-eval-access";
import { engineRunErrorResponse } from "@/lib/engine-runs";
import { EmptyState, LinkButton, PageHeader } from "../../components";
import { SuiteReview } from "./review";

export default async function SuiteReviewsPage() {
  await connection();
  let status = 200;
  let canWrite = false;
  try {
    const auth = await requireCustomEvalAuth("read");
    canWrite = customEvalAccessAllowed(auth, "write", process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL));
  } catch (error) {
    status = engineRunErrorResponse(error).status;
    if (status !== 401 && status !== 403) throw error;
  }
  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader title="Suite reviews" actions={<LinkButton href="/evals">Back to Evals</LinkButton>} />
      {status === 401 ? <EmptyState title="Sign in required" action={<LinkButton href="/login" primary>Sign in</LinkButton>} />
        : status === 403 ? <EmptyState title="Suite reviews unavailable" body="A workspace session with evaluation read access is required." />
        : <SuiteReview canWrite={canWrite} />}
    </div>
  );
}
