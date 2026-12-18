import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DiscoveryAndResearchPipeline,
  PipelineExecutionError,
  sanitizeErrorMessage,
  type IDatabaseOpportunityRepository,
} from "./workflow/pipeline";
import { TestFixtureDiscoverySource } from "./agents/hunter/sources/test-fixture-source";
import { AIProjectManagerOrchestrator } from "./agents/project-manager/orchestrator";

class InMemoryPipelineRepo implements IDatabaseOpportunityRepository {
  public opportunities: Array<Record<string, unknown> & { id: string }> = [];
  public scores: Array<Record<string, unknown> & { id: string }> = [];
  public executions: Array<Record<string, unknown>> = [];
  public failOn?: "fingerprints" | "saveOpportunity" | "schemaMissing" | "dbDown";

  async findExistingFingerprints(): Promise<string[]> {
    if (this.failOn === "schemaMissing") {
      const err = new Error('relation "project_opportunities" does not exist') as Error & { code?: string };
      err.code = "42P01";
      throw err;
    }
    if (this.failOn === "dbDown") {
      throw new Error("connect ECONNREFUSED postgres://admin:supersecret@db.internal:5432/nexora");
    }
    if (this.failOn === "fingerprints") {
      throw new Error("Fingerprints query failed");
    }
    return this.opportunities
      .map((o) => o.sourceExternalId as string | undefined)
      .filter((x): x is string => Boolean(x));
  }

  async saveOpportunity(record: Parameters<IDatabaseOpportunityRepository["saveOpportunity"]>[0]): Promise<{ id: string }> {
    if (this.failOn === "saveOpportunity") {
      throw new Error("Database write constraint error");
    }
    const id = `opp-${this.opportunities.length + 1}`;
    this.opportunities.push({ ...record, id });
    return { id };
  }

  async saveOpportunityScore(record: Parameters<NonNullable<IDatabaseOpportunityRepository["saveOpportunityScore"]>>[0]): Promise<{ id: string }> {
    const id = `score-${this.scores.length + 1}`;
    this.scores.push({ ...record, id });
    return { id };
  }

  async logAgentExecution(execution: Parameters<IDatabaseOpportunityRepository["logAgentExecution"]>[0]): Promise<void> {
    this.executions.push({ ...execution, loggedAt: new Date() });
  }
}

describe("Pipeline Execution & Production Reliability Suite", () => {
  it("1-4 & 13-14. Executes simple, multi-node, AI agent pipeline, stores results, and records execution history", async () => {
    const repo = new InMemoryPipelineRepo();
    const pipeline = new DiscoveryAndResearchPipeline({
      sources: [new TestFixtureDiscoverySource({ includeAnomalies: false })],
      repository: repo,
      scoringThreshold: 75,
    });

    const summary = await pipeline.runPipeline("org-test-1");
    assert.equal(summary.status, "completed");
    assert.ok(summary.executionId.length > 0);
    assert.equal(summary.pipelineId, "discovery-research-pipeline");
    assert.ok(summary.durationMs >= 0);
    assert.ok(summary.ingestedProjects.length > 0);
    assert.equal(repo.opportunities.length, summary.ingestedProjects.length);
    assert.equal(repo.scores.length, summary.ingestedProjects.length);
    assert.equal(repo.executions.length, 4);
  });

  it("5. Multiple connected agents enforce dependency order via orchestrator", () => {
    const orchestrator = new AIProjectManagerOrchestrator();
    const blocked = orchestrator.validatePrerequisites("proposal_generator", {
      id: "opp-1",
      organizationId: "org-1",
      title: "AI Platform",
      status: "discovered",
      isQualified: false,
      hasResearch: false,
      hasAnalysis: false,
    });
    assert.equal(blocked.allowed, false);

    const allowed = orchestrator.validatePrerequisites("proposal_generator", {
      id: "opp-1",
      organizationId: "org-1",
      title: "AI Platform",
      status: "scored",
      overallScore: 86,
      isQualified: true,
      hasResearch: true,
      hasAnalysis: true,
    });
    assert.equal(allowed.allowed, true);
  });

  it("6. Rejects invalid node configuration", async () => {
    const pipeline = new DiscoveryAndResearchPipeline({ scoringThreshold: 150 });
    await assert.rejects(
      () => pipeline.runPipeline("org-test-1"),
      (err: unknown) => err instanceof PipelineExecutionError && err.errorCode === "INVALID_NODE_CONFIG" && err.nodeId === "input_validation",
    );

    assert.throws(
      () => pipeline.registerSource({ platform: "", isPermittedPublicSource: true } as any),
      (err: unknown) => err instanceof PipelineExecutionError && err.errorCode === "INVALID_NODE_CONFIG",
    );
  });

  it("7. Rejects missing required inputs", async () => {
    const pipeline = new DiscoveryAndResearchPipeline();
    await assert.rejects(
      () => pipeline.runPipeline(""),
      (err: unknown) => err instanceof PipelineExecutionError && err.errorCode === "MISSING_INPUTS" && err.nodeId === "input_validation",
    );
  });

  it("8. Classifies invalid API credentials and sanitizes secret tokens", async () => {
    const repo = new InMemoryPipelineRepo();
    const pipeline = new DiscoveryAndResearchPipeline({
      sources: [new TestFixtureDiscoverySource({ includeAnomalies: false })],
      repository: repo,
    });

    // Simulate an external provider throwing 401 with an API key in the message
    (pipeline as unknown as { researcher: { researchClient: () => Promise<never> } }).researcher.researchClient = async () => {
      throw new Error("401 Unauthorized: invalid API key sk-live-secret1234567890");
    };

    await assert.rejects(
      () => pipeline.runPipeline("org-test-1"),
      (err: unknown) => {
        if (!(err instanceof PipelineExecutionError)) return false;
        return (
          err.errorCode === "INVALID_CREDENTIALS" &&
          err.nodeId === "client_researcher" &&
          !err.safeMessage.includes("sk-live-secret1234567890")
        );
      },
    );
    assert.equal(repo.executions.some((e) => e.status === "failed"), true);
  });

  it("9. Handles external API timeout cleanly", async () => {
    const repo = new InMemoryPipelineRepo();
    const pipeline = new DiscoveryAndResearchPipeline({
      sources: [
        {
          platform: "slow_source",
          isPermittedPublicSource: true,
          async fetchListings() {
            return await new Promise((resolve) => setTimeout(() => resolve([]), 300));
          },
        },
      ],
      repository: repo,
    });

    await assert.rejects(
      () => pipeline.runPipeline("org-test-1", { nodeTimeoutMs: 25 }),
      (err: unknown) => err instanceof PipelineExecutionError && err.errorCode === "EXTERNAL_API_TIMEOUT",
    );
  });

  it("10. Handles database schema missing and connection failures safely without leaking DB password", async () => {
    const schemaRepo = new InMemoryPipelineRepo();
    schemaRepo.failOn = "schemaMissing";
    const p1 = new DiscoveryAndResearchPipeline({ repository: schemaRepo });
    await assert.rejects(
      () => p1.runPipeline("org-test-1"),
      (err: unknown) => err instanceof PipelineExecutionError && err.errorCode === "DB_SCHEMA_MISSING",
    );

    const downRepo = new InMemoryPipelineRepo();
    downRepo.failOn = "dbDown";
    const p2 = new DiscoveryAndResearchPipeline({ repository: downRepo });
    await assert.rejects(
      () => p2.runPipeline("org-test-1"),
      (err: unknown) =>
        err instanceof PipelineExecutionError &&
        err.errorCode === "DB_CONNECTION_ERROR" &&
        !err.safeMessage.includes("supersecret"),
    );

    assert.equal(
      sanitizeErrorMessage(new Error("Bearer eyJhbGciOiJIUzI1NiJ9.abc.def")).includes("eyJ"),
      false,
    );
  });

  it("11. Supports pipeline cancellation via AbortSignal", async () => {
    const controller = new AbortController();
    controller.abort();
    const pipeline = new DiscoveryAndResearchPipeline({
      sources: [new TestFixtureDiscoverySource({ includeAnomalies: false })],
    });

    await assert.rejects(
      () => pipeline.runPipeline("org-test-1", { signal: controller.signal }),
      (err: unknown) => err instanceof PipelineExecutionError && err.errorCode === "PIPELINE_CANCELLED",
    );
  });

  it("12. Supports pipeline execution retry after transient failure", async () => {
    const repo = new InMemoryPipelineRepo();
    repo.failOn = "fingerprints";
    const pipeline = new DiscoveryAndResearchPipeline({
      sources: [new TestFixtureDiscoverySource({ includeAnomalies: false })],
      repository: repo,
    });

    await assert.rejects(() => pipeline.runPipeline("org-test-1"));

    repo.failOn = undefined;
    const retryResult = await pipeline.runPipeline("org-test-1");
    assert.equal(retryResult.status, "completed");
    assert.ok(retryResult.ingestedProjects.length > 0);
  });
});
