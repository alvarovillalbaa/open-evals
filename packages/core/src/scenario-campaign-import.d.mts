import type { ScenarioCampaignSummary } from "./scenario-campaign-artifact.mjs";

export interface ScenarioCliArchiveSources { plan: string; journal: string; results: string }
export interface ScenarioCliArchivePin {
  schema: "open-evals-scenario-campaign-source-pin-v1";
  planSha256: string;
  journalSha256: string;
  resultsSha256: string;
}
export interface ScenarioCliArchiveImport {
  schema: "open-evals-scenario-campaign-import-v1";
  pin: ScenarioCliArchivePin;
  sources: ScenarioCliArchiveSources;
  summary: ScenarioCampaignSummary;
  fingerprint: string;
}
export interface ScenarioCliRecoveryAttempt { plan: string; journal: string; results: string | null }
export interface ScenarioCliRecoveryPin {
  schema: "open-evals-scenario-campaign-source-pin-v2";
  attempts: { planFileSha256: string; journalSha256: string; resultFileSha256: string | null }[];
}
export interface ScenarioCliRecoverySummary extends ScenarioCampaignSummary { attempts: number; reused: number }
export interface ScenarioCliRecoveryImport {
  schema: "open-evals-scenario-campaign-import-v2";
  pin: ScenarioCliRecoveryPin;
  sources: ScenarioCliRecoveryAttempt[];
  summary: ScenarioCliRecoverySummary;
  fingerprint: string;
}

export const SCENARIO_CAMPAIGN_ARTIFACT_BYTES: number;
export const SCENARIO_CAMPAIGN_MAX_ATTEMPTS: number;
export function fingerprintScenarioCliArchive(value: unknown): ScenarioCliArchivePin;
export function fingerprintScenarioCliRecovery(value: unknown): ScenarioCliRecoveryPin;
export function isScenarioCliImport(value: unknown): boolean;
export function importScenarioCliArchive(pin: unknown, sources: unknown): Promise<ScenarioCliArchiveImport>;
export function importScenarioCliRecovery(pin: unknown, sources: unknown): Promise<ScenarioCliRecoveryImport>;
interface ScenarioCliReplayed {
  plan: unknown; results: unknown[]; events: unknown[];
  fingerprint: string;
}
export function replayScenarioCliImport(value: ScenarioCliArchiveImport): Promise<ScenarioCliReplayed & {
  pin: ScenarioCliArchivePin; summary: ScenarioCampaignSummary;
}>;
export function replayScenarioCliImport(value: ScenarioCliRecoveryImport): Promise<ScenarioCliReplayed & {
  pin: ScenarioCliRecoveryPin; summary: ScenarioCliRecoverySummary;
}>;
export function replayScenarioCliImport(value: unknown): Promise<ScenarioCliReplayed & {
  pin: ScenarioCliArchivePin | ScenarioCliRecoveryPin; summary: ScenarioCampaignSummary | ScenarioCliRecoverySummary;
}>;
