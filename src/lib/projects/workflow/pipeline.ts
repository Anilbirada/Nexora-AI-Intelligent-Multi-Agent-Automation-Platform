/**
 * NEXGEN GLOBAL AI — Phase 2 & 3 Workflow Orchestration Pipeline
 *
 * Implements the complete automated pipeline across the first 4 agents:
 *
 * Project Sources
 *       ↓
 * [1. Global Project Hunter] (Multi-source discovery, filtering, SHA-256 deduplication)
 *       ↓
 * [2. Client Researcher] (Factual client verification, digital footprint, credibility)
 *       ↓
 * [3. Project Analyzer] (Requirements, architecture, tech stack, duration, milestones, risks)
 *       ↓
 * [4. Opportunity Scoring Agent] (5-factor matrix, grades A-F, threshold 75, safe disqualification)
 *       ↓
 * [Qualified / Review / Rejected]
 *       ↓
 * Database Ingestion (Scoped to tenant organization with atomic telemetry audit)
 */

import { randomUUID } from "node:crypto";
import { GlobalProjectHunter, type QualifiedHunterProject } from "../agents/hunter/hunter";
import type { IProjectDiscoverySource } from "../agents/hunter/types";
import { ClientResearcher } from "../agents/researcher/researcher";
import type { ResearchedClientProfile } from "../agents/researcher/types";
import { ProjectAnalyzer } from "../agents/analyzer/analyzer";
import type { StructuredProjectAnalysis } from "../agents/analyzer/types";
import { OpportunityScoringAgent } from "../agents/scoring/scoring";
import type { DetailedScoringReport } from "../agents/scoring/types";
import { DashboardMetricsCalculator, type DashboardExecutiveMetrics } from "../dashboard/metrics";

export type PipelineNodeId =
  | "input_validation"
  | "global_project_hunter"
  | "client_researcher"
  | "project_analyzer"
  | "opportunity_scoring"
  | "database_ingestion"
  | "pipeline_cancellation"
  | "pipeline_orchestrator";

export type PipelineErrorCode =
  | "VALIDATION_ERROR"
  | "INVALID_NODE_CONFIG"
  | "MISSING_INPUTS"
  | "EXTERNAL_API_TIMEOUT"
  | "INVALID_CREDENTIALS"
  | "DB_SCHEMA_MISSING"
  | "DB_CONNECTION_ERROR"
  | "NODE_EXECUTION_ERROR"
  | "PIPELINE_CANCELLED"
  | "DUPLICATE_EXECUTION"
  | "INTERNAL_ERROR";

export function sanitizeErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? "Unknown error");
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s@]+@/gi, "postgresql://***:***@")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer ***")
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, "***")
    .slice(0, 400);
}

export function classifyPipelineError(err: unknown): PipelineErrorCode {
  if (err instanceof PipelineExecutionError) return err.errorCode;
  const msg = (err instanceof Error ? err.message : String(err ?? "")).toLowerCase();
  const code = (err as { code?: string })?.code;

  if (code === "42P01" || (msg.includes("relation") && msg.includes("does not exist"))) {
    return "DB_SCHEMA_MISSING";
  }
  if (
    code === "ECONNREFUSED" ||
    code === "ETIMEDOUT" ||
    code === "57P01" ||
    msg.includes("connect econnrefused") ||
    msg.includes("database_url is not set") ||
    msg.includes("self-signed certificate")
  ) {
    return "DB_CONNECTION_ERROR";
  }
  if (msg.includes("abort") || msg.includes("timed out") || msg.includes("timeout")) {
    return "EXTERNAL_API_TIMEOUT";
  }
  if (msg.includes("401") || msg.includes("403") || msg.includes("unauthorized") || msg.includes("invalid api key") || msg.includes("credentials")) {
    return "INVALID_CREDENTIALS";
  }
  return "NODE_EXECUTION_ERROR";
}

export class PipelineExecutionError extends Error {
  public readonly executionId: string;
  public readonly pipelineId: string;
  public readonly nodeId: PipelineNodeId;
  public readonly errorCode: PipelineErrorCode;
  public readonly startedAt: Date;
  public readonly completedAt: Date;
  public readonly durationMs: number;
  public readonly safeMessage: string;

  constructor(params: {
    executionId: string;
    pipelineId: string;
    nodeId: PipelineNodeId;
    errorCode: PipelineErrorCode;
    startedAt: Date;
    message: string;
    cause?: unknown;
  }) {
    const completedAt = new Date();
    const safeMessage = sanitizeErrorMessage(params.message);
    super(safeMessage);
    this.name = "PipelineExecutionError";
    this.executionId = params.executionId;
    this.pipelineId = params.pipelineId;
    this.nodeId = params.nodeId;
    this.errorCode = params.errorCode;
    this.startedAt = params.startedAt;
    this.completedAt = completedAt;
    this.durationMs = Math.max(0, completedAt.getTime() - params.startedAt.getTime());
    this.safeMessage = safeMessage;
    if (params.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = params.cause;
    }
  }

  public toJSON() {
    return {
      executionId: this.executionId,
      pipelineId: this.pipelineId,
      nodeId: this.nodeId,
      status: "failed" as const,
      startedAt: this.startedAt.toISOString(),
      completedAt: this.completedAt.toISOString(),
      durationMs: this.durationMs,
      errorCode: this.errorCode,
      failureReason: this.safeMessage,
    };
  }
}

export type IngestedProjectResult = {
  opportunityId: string;
  title: string;
  category: string;
  clientName: string;
  domain?: string;
  budgetFormatted: string;
  credibilityScore: number;
  credibilityTier: string;
  isVerified: boolean;
  complexityLevel: string;
  overallScore: number;
  qualificationGrade: string;
  isQualified: boolean;
  recommendedAction: string;
  status: "discovered" | "scored" | "rejected";
  analysisReport: StructuredProjectAnalysis;
  scoringReport: DetailedScoringReport;
};

export type PipelineNodeError = {
  nodeId: PipelineNodeId;
  projectTitle?: string;
  errorCode: PipelineErrorCode;
  message: string;
};

export type PipelineExecutionSummary = {
  executionId: string;
  pipelineId: string;
  status: "completed" | "partial";
  startedAt: Date;
  completedAt: Date;
  durationMs: number;
  organizationId: string;
  executedAt: Date;
  hunterDiscovered: number;
  duplicatesFiltered: number;
  suspiciousFiltered: number;
  expiredFiltered: number;
  ingestedProjects: IngestedProjectResult[];
  nodeErrors: PipelineNodeError[];
  dashboardMetrics: DashboardExecutiveMetrics;
};

export interface IDatabaseOpportunityRepository {
  findExistingFingerprints(organizationId: string): Promise<string[]>;
  saveOpportunity(record: {
    organizationId: string;
    title: string;
    description: string;
    category: string;
    subcategories: string[];
    sourcePlatform: string;
    sourceUrl: string;
    sourceExternalId?: string;
    clientName?: string;
    clientDomain?: string;
    clientCountry?: string;
    clientRegion?: string;
    estimatedBudgetMin?: number;
    estimatedBudgetMax?: number;
    currency: string;
    budgetType: "fixed_price" | "hourly" | "retainer" | "unknown";
    requiredSkills: string[];
    scopeComplexity?: "low" | "medium" | "high" | "enterprise";
    timelineDays?: number;
    status: "discovered" | "scored" | "rejected";
    rawPayload: Record<string, unknown>;
    metadata: Record<string, unknown>;
  }): Promise<{ id: string }>;
  saveOpportunityScore?(record: {
    opportunityId: string;
    organizationId: string;
    overallScore: number;
    qualificationGrade: "A" | "B" | "C" | "D" | "F";
    isQualified: boolean;
    budgetViabilityScore: number;
    techStackAlignmentScore: number;
    clientLegitimacyScore: number;
    competitionScore: number;
    timelineFeasibilityScore: number;
    confidenceLevel: number;
    reasoningSummary: string;
    scoringFactors: Record<string, unknown>;
    recommendedAction: "priority_proposal" | "standard_proposal" | "monitor" | "pass";
    scoredByAgent: string;
  }): Promise<{ id: string }>;
  logAgentExecution(execution: {
    organizationId: string;
    agentType: "global_project_hunter" | "client_researcher" | "project_analyzer" | "opportunity_scoring";
    status: "completed" | "failed";
    inputPayload: Record<string, unknown>;
    outputPayload: Record<string, unknown>;
    durationMs: number;
    tokensUsed?: number;
    costEstimate?: number;
  }): Promise<void>;
}

export class DiscoveryAndResearchPipeline {
  private readonly hunter: GlobalProjectHunter;
  private readonly researcher: ClientResearcher;
  private readonly analyzer: ProjectAnalyzer;
  private readonly scoringAgent: OpportunityScoringAgent;
  private readonly repository?: IDatabaseOpportunityRepository;
  private readonly scoringThreshold?: number;
  private readonly pipelineId = "discovery-research-pipeline";

  constructor(options?: {
    sources?: IProjectDiscoverySource[];
    repository?: IDatabaseOpportunityRepository;
    scoringThreshold?: number;
  }) {
    this.hunter = new GlobalProjectHunter(options?.sources || []);
    this.researcher = new ClientResearcher();
    this.analyzer = new ProjectAnalyzer();
    this.scoringThreshold = options?.scoringThreshold;
    this.scoringAgent = new OpportunityScoringAgent({
      threshold: options?.scoringThreshold,
    });
    this.repository = options?.repository;
  }

  public registerSource(source: IProjectDiscoverySource): void {
    if (!source || typeof source.fetchListings !== "function" || !source.platform) {
      throw new PipelineExecutionError({
        executionId: randomUUID(),
        pipelineId: this.pipelineId,
        nodeId: "input_validation",
        errorCode: "INVALID_NODE_CONFIG",
        startedAt: new Date(),
        message: "Invalid discovery source configuration: source must define platform and fetchListings()",
      });
    }
    this.hunter.registerSource(source);
  }

  private assertNotCancelled(signal: AbortSignal | undefined, executionId: string, startedAt: Date): void {
    if (signal?.aborted) {
      throw new PipelineExecutionError({
        executionId,
        pipelineId: this.pipelineId,
        nodeId: "pipeline_cancellation",
        errorCode: "PIPELINE_CANCELLED",
        startedAt,
        message: "Pipeline execution was cancelled before completion.",
      });
    }
  }

  private async safeLogExecution(execution: Parameters<IDatabaseOpportunityRepository["logAgentExecution"]>[0]): Promise<void> {
    if (!this.repository) return;
    try {
      await this.repository.logAgentExecution(execution);
    } catch (logErr) {
      console.warn("[DiscoveryAndResearchPipeline] Telemetry log warning:", sanitizeErrorMessage(logErr));
    }
  }

  /**
   * Runs the complete end-to-end 4-agent discovery, analysis, and qualification workflow.
   */
  public async runPipeline(
    organizationId: string,
    options?: {
      executionId?: string;
      pipelineId?: string;
      signal?: AbortSignal;
      nodeTimeoutMs?: number;
    },
  ): Promise<PipelineExecutionSummary> {
    const startTime = Date.now();
    const startedAt = new Date(startTime);
    const executionId = options?.executionId || randomUUID();
    const pipelineId = options?.pipelineId || this.pipelineId;

    if (!organizationId || typeof organizationId !== "string" || organizationId.trim().length === 0) {
      throw new PipelineExecutionError({
        executionId,
        pipelineId,
        nodeId: "input_validation",
        errorCode: "MISSING_INPUTS",
        startedAt,
        message: "Missing required organizationId for pipeline execution.",
      });
    }

    if (
      this.scoringThreshold !== undefined &&
      (typeof this.scoringThreshold !== "number" || Number.isNaN(this.scoringThreshold) || this.scoringThreshold < 0 || this.scoringThreshold > 100)
    ) {
      throw new PipelineExecutionError({
        executionId,
        pipelineId,
        nodeId: "input_validation",
        errorCode: "INVALID_NODE_CONFIG",
        startedAt,
        message: "Invalid scoringThreshold: must be a number between 0 and 100.",
      });
    }

    this.assertNotCancelled(options?.signal, executionId, startedAt);

    // 1. Seed existing database fingerprints for this organization to prevent duplicates
    if (this.repository) {
      try {
        const existingFingerprints = await this.repository.findExistingFingerprints(organizationId);
        this.hunter.seedKnownFingerprints(existingFingerprints);
      } catch (err) {
        throw new PipelineExecutionError({
          executionId,
          pipelineId,
          nodeId: "database_ingestion",
          errorCode: classifyPipelineError(err),
          startedAt,
          message: `Failed to query existing fingerprints: ${sanitizeErrorMessage(err)}`,
          cause: err,
        });
      }
    }

    this.assertNotCancelled(options?.signal, executionId, startedAt);

    // 2. Execute Agent 1: Global Project Hunter Discovery
    const hunterStart = Date.now();
    let hunterResult: Awaited<ReturnType<GlobalProjectHunter["executeDiscovery"]>>;
    try {
      const discoveryPromise = this.hunter.executeDiscovery();
      if (options?.nodeTimeoutMs && options.nodeTimeoutMs > 0) {
        hunterResult = await Promise.race([
          discoveryPromise,
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error(`Hunter discovery timed out after ${options.nodeTimeoutMs}ms`)), options.nodeTimeoutMs),
          ),
        ]);
      } else {
        hunterResult = await discoveryPromise;
      }
    } catch (err) {
      const durationMs = Date.now() - hunterStart;
      const errorCode = classifyPipelineError(err);
      await this.safeLogExecution({
        organizationId,
        agentType: "global_project_hunter",
        status: "failed",
        inputPayload: { executionId, pipelineId, target: "all_registered_sources" },
        outputPayload: { errorCode, error: sanitizeErrorMessage(err) },
        durationMs,
      });
      throw new PipelineExecutionError({
        executionId,
        pipelineId,
        nodeId: "global_project_hunter",
        errorCode,
        startedAt,
        message: `Discovery node failed: ${sanitizeErrorMessage(err)}`,
        cause: err,
      });
    }
    const hunterDuration = Date.now() - hunterStart;

    await this.safeLogExecution({
      organizationId,
      agentType: "global_project_hunter",
      status: "completed",
      inputPayload: { executionId, pipelineId, target: "all_registered_sources" },
      outputPayload: {
        totalDiscovered: hunterResult.totalDiscovered,
        qualified: hunterResult.qualifiedProjects.length,
        duplicates: hunterResult.duplicatesFiltered,
        suspicious: hunterResult.suspiciousFiltered,
        expired: hunterResult.expiredFiltered,
      },
      durationMs: hunterDuration,
    });

    // Process all qualified hunter listings through Agents 2, 3, and 4
    const ingestedProjects: IngestedProjectResult[] = [];
    const nodeErrors: PipelineNodeError[] = [];
    const enrichedListingsForMetrics: Array<{
      category: string;
      country?: string;
      isVerified: boolean;
      credibilityTier: string;
      overallScore: number;
    }> = [];

    let totalResearcherTime = 0;
    let totalAnalyzerTime = 0;
    let totalScoringTime = 0;

    for (const project of hunterResult.qualifiedProjects) {
      this.assertNotCancelled(options?.signal, executionId, startedAt);

      let currentNode: PipelineNodeId = "client_researcher";
      try {
        // 3. Execute Agent 2: Client Researcher
        const resStart = Date.now();
        const clientProfile: ResearchedClientProfile = await this.researcher.researchClient(project);
        totalResearcherTime += Date.now() - resStart;

        this.assertNotCancelled(options?.signal, executionId, startedAt);

        // 4. Execute Agent 3: Project Analyzer
        currentNode = "project_analyzer";
        const anaStart = Date.now();
        const analysis: StructuredProjectAnalysis = await this.analyzer.analyzeProject(project, clientProfile);
        totalAnalyzerTime += Date.now() - anaStart;

        this.assertNotCancelled(options?.signal, executionId, startedAt);

        // 5. Execute Agent 4: Opportunity Scoring Agent
        currentNode = "opportunity_scoring";
        const scoreStart = Date.now();
        const scoring: DetailedScoringReport = await this.scoringAgent.scoreOpportunity({
          project,
          clientProfile,
          analysis,
        });
        totalScoringTime += Date.now() - scoreStart;

        // Determine Lifecycle Opportunity Status
        let status: "discovered" | "scored" | "rejected" = "discovered";
        if (scoring.isDisqualified) {
          status = "rejected";
        } else if (scoring.isQualified) {
          status = "scored"; // Scored and qualified, ready for Proposal Generator!
        } else {
          status = "discovered"; // Under review / monitor
        }

        let savedId = `sim-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

        // 6. Database Ingestion (Scoped strictly to organizationId)
        currentNode = "database_ingestion";
        if (this.repository) {
          const savedOpp = await this.repository.saveOpportunity({
            organizationId,
            title: project.title,
            description: project.description,
            category: project.primaryCategory,
            subcategories: project.subcategories,
            sourcePlatform: project.sourcePlatform,
            sourceUrl: project.sourceUrl,
            sourceExternalId: project.sourceExternalId,
            clientName: clientProfile.companyName,
            clientDomain: clientProfile.domain,
            clientCountry: clientProfile.country,
            clientRegion: clientProfile.region,
            estimatedBudgetMin: project.budgetMin,
            estimatedBudgetMax: project.budgetMax,
            currency: project.currency,
            budgetType: project.budgetType,
            requiredSkills: project.requiredSkills,
            scopeComplexity: analysis.complexityLevel,
            timelineDays: analysis.estimatedDuration.estimatedTimelineDays,
            status,
            rawPayload: {
              contentHash: project.contentHash,
              evidenceUrls: clientProfile.evidenceUrls,
              techStackDetected: clientProfile.techStackDetected,
            },
            metadata: {
              credibilityScore: clientProfile.credibilityScore,
              credibilityTier: clientProfile.credibilityTier,
              isVerified: clientProfile.isVerified,
              riskFlags: clientProfile.riskFlags,
              missingInformation: clientProfile.missingInformation,
              researchSummary: clientProfile.researchSummary,
              researchedAt: clientProfile.researchedAt.toISOString(),
              analysisSummary: analysis.projectSummary,
              recommendedArchitecture: analysis.recommendedArchitecture,
              technologyRecommendations: analysis.technologyRecommendations,
              milestones: analysis.milestones,
              deliveryRisks: analysis.risks,
              scoringSummary: scoring.summaryReasoning,
              overallScore: scoring.overallScore,
              qualificationGrade: scoring.qualificationGrade,
              isQualified: scoring.isQualified,
              recommendedAction: scoring.recommendedAction,
            },
          });
          savedId = savedOpp.id;

          // If repository supports opportunity scores table:
          if (this.repository.saveOpportunityScore) {
            await this.repository.saveOpportunityScore({
              opportunityId: savedId,
              organizationId,
              overallScore: scoring.overallScore,
              qualificationGrade: scoring.qualificationGrade,
              isQualified: scoring.isQualified,
              budgetViabilityScore: scoring.factors.budgetViability.score,
              techStackAlignmentScore: scoring.factors.techStackAlignment.score,
              clientLegitimacyScore: scoring.factors.clientLegitimacy.score,
              competitionScore: scoring.factors.competition.score,
              timelineFeasibilityScore: scoring.factors.timelineFeasibility.score,
              confidenceLevel: scoring.confidenceLevel,
              reasoningSummary: scoring.summaryReasoning,
              scoringFactors: {
                budgetViability: scoring.factors.budgetViability,
                techStackAlignment: scoring.factors.techStackAlignment,
                clientLegitimacy: scoring.factors.clientLegitimacy,
                competition: scoring.factors.competition,
                timelineFeasibility: scoring.factors.timelineFeasibility,
              },
              recommendedAction: scoring.recommendedAction,
              scoredByAgent: scoring.scoredByAgent,
            });
          }
        }

        const budgetFormatted = project.budgetMin && project.budgetMax
          ? `${project.currency} ${project.budgetMin.toLocaleString()} - ${project.budgetMax.toLocaleString()}`
          : project.budgetMin
          ? `${project.currency} ${project.budgetMin.toLocaleString()}+`
          : "Budget Unspecified";

        ingestedProjects.push({
          opportunityId: savedId,
          title: project.title,
          category: project.primaryCategory,
          clientName: clientProfile.companyName,
          domain: clientProfile.domain,
          budgetFormatted,
          credibilityScore: clientProfile.credibilityScore,
          credibilityTier: clientProfile.credibilityTier,
          isVerified: clientProfile.isVerified,
          complexityLevel: analysis.complexityLevel,
          overallScore: scoring.overallScore,
          qualificationGrade: scoring.qualificationGrade,
          isQualified: scoring.isQualified,
          recommendedAction: scoring.recommendedAction,
          status,
          analysisReport: analysis,
          scoringReport: scoring,
        });

        enrichedListingsForMetrics.push({
          category: project.primaryCategory,
          country: clientProfile.country,
          isVerified: clientProfile.isVerified,
          credibilityTier: clientProfile.credibilityTier,
          overallScore: scoring.overallScore,
        });
      } catch (err) {
        if (err instanceof PipelineExecutionError) {
          throw err;
        }
        const errorCode = classifyPipelineError(err);
        const safeMsg = sanitizeErrorMessage(err);

        // Fatal infrastructure errors (missing schema, DB unreachable, invalid credentials) abort immediately
        if (errorCode === "DB_SCHEMA_MISSING" || errorCode === "DB_CONNECTION_ERROR" || errorCode === "INVALID_CREDENTIALS") {
          const failedAgentType =
            currentNode === "client_researcher" || currentNode === "project_analyzer" || currentNode === "opportunity_scoring"
              ? currentNode
              : "opportunity_scoring";
          await this.safeLogExecution({
            organizationId,
            agentType: failedAgentType,
            status: "failed",
            inputPayload: { executionId, pipelineId, nodeId: currentNode, projectTitle: project.title },
            outputPayload: { errorCode, error: safeMsg },
            durationMs: Date.now() - startTime,
          });
          throw new PipelineExecutionError({
            executionId,
            pipelineId,
            nodeId: currentNode,
            errorCode,
            startedAt,
            message: safeMsg,
            cause: err,
          });
        }

        // Isolate per-project non-fatal node errors so remaining projects still complete
        nodeErrors.push({
          nodeId: currentNode,
          projectTitle: project.title,
          errorCode,
          message: safeMsg,
        });
      }
    }

    // Telemetry logging for Agents 2, 3, and 4
    await this.safeLogExecution({
      organizationId,
      agentType: "client_researcher",
      status: "completed",
      inputPayload: { executionId, pipelineId, projectsCount: hunterResult.qualifiedProjects.length },
      outputPayload: { researchedCount: ingestedProjects.length, errorsCount: nodeErrors.filter((e) => e.nodeId === "client_researcher").length },
      durationMs: totalResearcherTime,
    });

    await this.safeLogExecution({
      organizationId,
      agentType: "project_analyzer",
      status: "completed",
      inputPayload: { executionId, pipelineId, projectsCount: hunterResult.qualifiedProjects.length },
      outputPayload: { analyzedCount: ingestedProjects.length, errorsCount: nodeErrors.filter((e) => e.nodeId === "project_analyzer").length },
      durationMs: totalAnalyzerTime,
    });

    await this.safeLogExecution({
      organizationId,
      agentType: "opportunity_scoring",
      status: "completed",
      inputPayload: { executionId, pipelineId, projectsCount: hunterResult.qualifiedProjects.length },
      outputPayload: {
        scoredCount: ingestedProjects.length,
        qualifiedCount: ingestedProjects.filter((p) => p.isQualified).length,
        errorsCount: nodeErrors.filter((e) => e.nodeId === "opportunity_scoring" || e.nodeId === "database_ingestion").length,
      },
      durationMs: totalScoringTime,
    });

    // 7. Calculate Dashboard Metrics
    const dashboardMetrics = DashboardMetricsCalculator.calculate({
      totalDiscovered: hunterResult.totalDiscovered,
      qualifiedListings: enrichedListingsForMetrics,
      duplicateCount: hunterResult.duplicatesFiltered,
      suspiciousCount: hunterResult.suspiciousFiltered,
      expiredCount: hunterResult.expiredFiltered,
      agentExecutions: [
        {
          agentType: "global_project_hunter",
          status: "completed",
          startedAt: new Date(startTime),
        },
        {
          agentType: "client_researcher",
          status: "completed",
          startedAt: new Date(startTime + hunterDuration),
        },
        {
          agentType: "project_analyzer",
          status: "completed",
          startedAt: new Date(startTime + hunterDuration + totalResearcherTime),
        },
        {
          agentType: "opportunity_scoring",
          status: "completed",
          startedAt: new Date(startTime + hunterDuration + totalResearcherTime + totalAnalyzerTime),
        },
      ],
    });

    const completedAt = new Date();
    return {
      executionId,
      pipelineId,
      status: nodeErrors.length > 0 ? "partial" : "completed",
      startedAt,
      completedAt,
      durationMs: Math.max(0, completedAt.getTime() - startTime),
      organizationId,
      executedAt: completedAt,
      hunterDiscovered: hunterResult.totalDiscovered,
      duplicatesFiltered: hunterResult.duplicatesFiltered,
      suspiciousFiltered: hunterResult.suspiciousFiltered,
      expiredFiltered: hunterResult.expiredFiltered,
      ingestedProjects,
      nodeErrors,
      dashboardMetrics,
    };
  }
}
