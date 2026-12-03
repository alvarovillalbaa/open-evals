import { EmptyState, LinkButton, PageHeader } from "../../components";
import { requireScenarioCampaignAuth, scenarioCampaignRunErrorResponse } from "@/lib/scenario-campaign-runs";
import { ScenarioComparisonReview } from "./review";

export default async function ScenarioComparisonsPage() {
  let status = 200;
  try {
    await requireScenarioCampaignAuth("read");
  } catch (error) {
    status = scenarioCampaignRunErrorResponse(error).status;
    if (status !== 401 && status !== 403) throw error;
  }
  return (
    <div className="grid min-w-0 gap-6">
      <PageHeader title="Compare scenario campaigns" actions={<LinkButton href="/evals">Back to Evals</LinkButton>} />
      {status === 401 ? (
        <EmptyState title="Sign in required" action={<LinkButton href="/login" primary>Sign in</LinkButton>} />
      ) : status === 403 ? (
        <EmptyState title="Scenario comparisons unavailable" body="A workspace session with evaluation read access is required." />
      ) : <ScenarioComparisonReview />}
    </div>
  );
}
