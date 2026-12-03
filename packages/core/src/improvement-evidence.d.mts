export interface ImprovementRequest {
  campaignId: string;
  bindingFingerprint: string;
  executionId?: string;
}

export interface ImprovementReference {
  campaignId: string;
  driverSha256: string;
  planSha256: string;
  model: string;
  budgetMicrousd: number;
  maxCalls: number;
  bindingFingerprint: string;
}

export function improvementBinding(campaignId: unknown, plan: unknown, driverSha256: unknown): ImprovementReference;
export function readImprovementRequest(value: unknown): ImprovementRequest;
export function replayImprovementArtifact(artifact: unknown): Promise<{
  reference: { campaignId: string; bindingFingerprint: string };
  request: ImprovementRequest | null;
  improved: boolean;
  fingerprint: string;
}>;
