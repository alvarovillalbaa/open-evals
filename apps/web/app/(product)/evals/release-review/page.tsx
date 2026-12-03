import { requireCustomEvalAuth } from "@/lib/custom-evals";
import { engineRunErrorResponse } from "@/lib/engine-runs";
import { EmptyState, LinkButton, PageHeader } from "../../components";
import { ReleaseReview } from "./review";

export default async function ReleaseReviewPage() {
  let status = 200;
  try {
    await requireCustomEvalAuth("read");
  } catch (error) {
    status = engineRunErrorResponse(error).status;
    if (status !== 401 && status !== 403) throw error;
  }

  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader title="Release review" actions={<LinkButton href="/evals">Back to Evals</LinkButton>} />
      {status === 401 ? (
        <EmptyState title="Sign in required" action={<LinkButton href="/login" primary>Sign in</LinkButton>} />
      ) : status === 403 ? (
        <EmptyState title="Release review unavailable" body="A workspace session with evaluation read access is required." />
      ) : <ReleaseReview />}
    </div>
  );
}
