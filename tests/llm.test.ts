import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { performGeospatialAnalysis } from "../backend/core/geospatial";
import {
  generateAiRiskAssessment,
  extractApiErrorInfo,
  clearAiAssessmentCache,
  AiClientLike,
} from "../backend/core/llm_service";

describe("Gemini LLM Risk Assessment Service", () => {
  const originalApiKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    clearAiAssessmentCache();
  });

  afterEach(() => {
    if (originalApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalApiKey;
    }
  });

  it("returns structured MISSING_API_KEY error when GEMINI_API_KEY is unset", async () => {
    delete process.env.GEMINI_API_KEY;
    const stats = performGeospatialAnalysis(5.5891, -0.2145, 2000, "baseline");

    const result = await generateAiRiskAssessment(stats);
    assert.equal(result.ai, null);
    assert.ok(result.aiError !== null);
    assert.equal(result.aiError.code, "MISSING_API_KEY");
    assert.equal(result.aiError.status, 400);
    assert.ok(result.aiError.message.includes("Settings > Secrets"));
  });

  it("parses structured JSON output from Gemini and caches identical coordinate assessments", async () => {
    const stats = performGeospatialAnalysis(5.5891, -0.2145, 2000, "baseline");
    let callCount = 0;

    const mockClient: AiClientLike = {
      models: {
        generateContent: async () => {
          callCount += 1;
          return {
            text: JSON.stringify({
              summary: "Critical riparian flood exposure in the Odaw catchment.",
              reasoning: "Low elevation (12m ASL) and high urban density amplify runoff risk.",
              recommendations: [
                "Clear Odaw storm drains before peak monsoon rainfall.",
                "Establish community early-warning sirens.",
              ],
              citations: [
                {
                  name: "Ghana Hydrological Services Department (GHSD)",
                  dataset: "National Flood Hazard Zones",
                  attribution: "GHSD / NADMO",
                  link: "https://www.hydrological.gov.gh/",
                },
              ],
            }),
          };
        },
      },
    };

    const first = await generateAiRiskAssessment(stats, mockClient);
    assert.equal(first.aiError, null);
    assert.ok(first.ai !== null);
    assert.equal(first.ai.recommendations.length, 2);
    assert.equal(callCount, 1);

    // Second identical call should hit in-memory cache
    const second = await generateAiRiskAssessment(stats, mockClient);
    assert.equal(second.aiError, null);
    assert.deepEqual(second.ai, first.ai);
    assert.equal(callCount, 1);
  });

  it("retries transient 503 errors with backoff and succeeds on recovery", async () => {
    const stats = performGeospatialAnalysis(5.9875, 0.612, 3000, "baseline");
    let attempts = 0;

    const flakyClient: AiClientLike = {
      models: {
        generateContent: async () => {
          attempts += 1;
          if (attempts === 1) {
            const err = new Error("Service temporarily unavailable") as Error & { status?: number };
            err.status = 503;
            throw err;
          }
          return {
            text: JSON.stringify({
              summary: "Recovered risk summary for Lower Volta Basin.",
              reasoning: "Floodplain proximity drives inundation risk.",
              recommendations: ["Prepare elevated shelter logistics."],
              citations: [
                {
                  name: "WorldPop",
                  dataset: "Population Grid",
                  attribution: "WorldPop",
                },
              ],
            }),
          };
        },
      },
    };

    const result = await generateAiRiskAssessment(stats, flakyClient);
    assert.equal(attempts, 2);
    assert.equal(result.aiError, null);
    assert.ok(result.ai?.summary.includes("Lower Volta"));
  });

  it("halts immediately on daily 429 RESOURCE_EXHAUSTED quota error and surfaces guidance", async () => {
    const stats = performGeospatialAnalysis(6.6948, -1.6144, 1500, "heavy_monsoon");
    let attempts = 0;

    const quotaExhaustedClient: AiClientLike = {
      models: {
        generateContent: async () => {
          attempts += 1;
          throw new Error(
            'ApiError: {"error":{"code":429,"message":"Generate content requests per day limit exceeded on Free Tier.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"60273s"}]}}'
          );
        },
      },
    };

    const result = await generateAiRiskAssessment(stats, quotaExhaustedClient);
    assert.equal(attempts, 1);
    assert.equal(result.ai, null);
    assert.equal(result.aiError?.code, "RESOURCE_EXHAUSTED");
    assert.equal(result.aiError?.status, 429);
    assert.ok(result.aiError?.message.includes("Settings > Secrets"));
  });

  it("extracts API error classifications accurately for 403 and 404 responses", () => {
    const invalidKey = extractApiErrorInfo({ status: 403, code: "PERMISSION_DENIED", message: "API_KEY_INVALID" });
    assert.equal(invalidKey.code, "API_KEY_INVALID");
    assert.equal(invalidKey.status, 403);

    const notFound = extractApiErrorInfo({ status: 404, code: "NOT_FOUND", message: "Model not found" });
    assert.equal(notFound.code, "MODEL_NOT_FOUND");
    assert.equal(notFound.status, 404);
  });
});
