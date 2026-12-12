import { GoogleGenAI, Type } from "@google/genai";
import { GeospatialAnalysisResult } from "./geospatial";

let aiClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is required");
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
  }
  return aiClient;
}

export interface RiskAnalysisAiResponse {
  summary: string;
  reasoning: string;
  recommendations: string[];
  citations: {
    name: string;
    dataset: string;
    attribution: string;
    link: string;
  }[];
}

export interface AiServiceError {
  code: string;
  status?: number;
  message: string;
}

export interface AiRiskAssessmentResult {
  ai: RiskAnalysisAiResponse | null;
  aiError: AiServiceError | null;
}

const AI_MODEL = "gemini-4-hydrogen";
const MAX_CACHE_ENTRIES = 100;
const assessmentCache = new Map<string, RiskAnalysisAiResponse>();

function buildCacheKey(stats: GeospatialAnalysisResult): string {
  const scenarioId = stats.selectedScenario?.id || "baseline";
  return `${stats.latitude.toFixed(4)}|${stats.longitude.toFixed(4)}|${stats.bufferRadiusKm.toFixed(2)}|${scenarioId}`;
}

function setCachedAssessment(key: string, value: RiskAnalysisAiResponse): void {
  if (assessmentCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = assessmentCache.keys().next().value;
    if (oldestKey) {
      assessmentCache.delete(oldestKey);
    }
  }
  assessmentCache.set(key, value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface AiClientLike {
  models: {
    generateContent: (params: any) => Promise<{ text?: string }>;
  };
}

export function clearAiAssessmentCache(): void {
  assessmentCache.clear();
}

export function extractApiErrorInfo(error: unknown): { status?: number; code: string; message: string; isDailyQuota: boolean } {
  const errObj = error as { status?: number; code?: string; message?: string } | undefined;
  const rawMessage = errObj?.message || String(error || "");
  let status = typeof errObj?.status === "number" ? errObj.status : undefined;
  let apiStatusCode = errObj?.code || "";

  // Parse JSON payload embedded in SDK ApiError messages when present
  const jsonStart = rawMessage.indexOf("{");
  if (jsonStart !== -1) {
    try {
      const parsed = JSON.parse(rawMessage.slice(jsonStart));
      if (parsed?.error) {
        status = status ?? parsed.error.code;
        apiStatusCode = parsed.error.status || apiStatusCode;
      }
    } catch {
      // Ignore parse failures and rely on string matching below
    }
  }

  const lower = rawMessage.toLowerCase();
  const isDailyQuota =
    lower.includes("perday") ||
    lower.includes("per day") ||
    lower.includes("requestsperday") ||
    lower.includes("retrydelay");

  if (lower.includes("gemini_api_key environment variable is required")) {
    return {
      status: 400,
      code: "MISSING_API_KEY",
      message: "Gemini API key is not configured. Please check or set your API key in the Settings > Secrets panel.",
      isDailyQuota: false,
    };
  }

  if (status === 403 || apiStatusCode === "PERMISSION_DENIED" || lower.includes("api_key_invalid") || (status === 400 && lower.includes("api key"))) {
    return {
      status: status ?? 403,
      code: "API_KEY_INVALID",
      message: "Gemini API key is invalid or unauthorized. Please verify your API key in the Settings > Secrets panel.",
      isDailyQuota: false,
    };
  }

  if (status === 429 || apiStatusCode === "RESOURCE_EXHAUSTED" || lower.includes("resource_exhausted") || lower.includes("quota")) {
    return {
      status: 429,
      code: "RESOURCE_EXHAUSTED",
      message: "Gemini API quota exceeded (429). Upgrading to a paid tier increases your quota—you can select a billing-enabled API key in the Settings > Secrets panel.",
      isDailyQuota,
    };
  }

  if (status === 404 || apiStatusCode === "NOT_FOUND") {
    return {
      status: 404,
      code: "MODEL_NOT_FOUND",
      message: `Requested Gemini model (${AI_MODEL}) was not found or is currently unavailable.`,
      isDailyQuota: false,
    };
  }

  return {
    status,
    code: apiStatusCode || "GEMINI_API_ERROR",
    message: "Unable to generate AI risk assessment right now. Please try again shortly.",
    isDailyQuota: false,
  };
}

export async function generateAiRiskAssessment(
  stats: GeospatialAnalysisResult,
  clientOverride?: AiClientLike
): Promise<AiRiskAssessmentResult> {
  const cacheKey = buildCacheKey(stats);
  const cached = assessmentCache.get(cacheKey);
  if (cached) {
    return { ai: cached, aiError: null };
  }

  let ai: AiClientLike;
  try {
    ai = clientOverride ?? getAiClient();
  } catch (error) {
    const info = extractApiErrorInfo(error);
    return {
      ai: null,
      aiError: {
        code: info.code,
        status: info.status,
        message: info.message,
      },
    };
  }

  const locationDesc = stats.nearestFloodZone
    ? `This area is located ${stats.distanceToNearestZoneKm.toFixed(
        2
      )} km from the specified flood plane "${stats.nearestFloodZone.name}" in the ${
        stats.nearestFloodZone.region
      }. Historical context of this zone: ${
        stats.nearestFloodZone.historicalContext
      }. vulnerability Details: ${stats.nearestFloodZone.description}`
    : `This point resides in a general geographic sector with standard catchment properties.`;

  const activeScenarioDesc = stats.selectedScenario
    ? `Active Simulated Climate Scenario: "${stats.selectedScenario.name}"
- Scenario Impact: ${stats.selectedScenario.description}
- Rainfall Intensity Multiplier: ${stats.selectedScenario.rainfallFactor}x
- Flood Buffer Radius Multiplier: ${stats.selectedScenario.radiusMultiplier}x
- Projected Human Displacement Coefficient: ${stats.selectedScenario.displacementCoef}x
- Estimated Displaced Residents: ${stats.estimatedDisplacedPeople || 0} residents`
    : `Active Simulated Climate Scenario: Standard Baseline (1.0x standard factors)`;

  const prompt = `You are a Geospatial Intelligence & Crisis Response Specialist specializing in Ghanaian hydrology, working for the Ghana Hydrological Authority and NADMO.
Your task is to review a computed geospatial analysis package for a specific location in Ghana and provide a precise, highly professional, RAG-style structured Risk Assessment.

Computed Statistics for Coordinates (Lat: ${stats.latitude}, Lng: ${stats.longitude}):
- Geodesic distance to nearest known flood hazard zone: ${stats.distanceToNearestZoneKm.toFixed(2)} km
- Direct intersection state: ${stats.isInsideZone ? "DIRECT INTERSECTION" : "OUTSIDE HAZARD BOUNDARY"}
- Evaluated geographic severity rating: ${stats.evaluatedSeverity}
- Calculated population density (WorldPop-based): ${stats.estimatedPopulationDensity} inhabitants/km²
- Estimated total population exposed: ${stats.estimatedPeopleExposed} people
- Estimated building count affected: ${stats.estimatedBuildingsExposed} units (OpenStreetMap building footprints index)
- Estimated road infrastructure exposed: ${stats.estimatedRoadsExposedKm} km
- Computed core risk factors identified: ${stats.riskFactors.join(", ")}

Topographical Terrain Intelligence (DEM Data):
- Point Elevation: ${stats.elevationProfile.pointElevation} meters Above Sea Level (ASL)
- Slope Gradient: ${stats.elevationProfile.slopePercent}% (${stats.elevationProfile.slope}°)
- Slope Aspect: ${stats.elevationProfile.aspect}° (${stats.elevationProfile.aspectDirection})
- Elevation Range in Buffer: Min ${stats.elevationProfile.minElevation}m, Max ${stats.elevationProfile.maxElevation}m, Mean ${stats.elevationProfile.meanElevation}m

Simulated Climate Simulation Parameters:
${activeScenarioDesc}

Topography Context of the Nearest Known Region:
${locationDesc}

Instructions:
1. Deliver an elite-level technical risk "summary" (2-3 sentences), highly authoritative, referencing the simulated event, the local elevation (${stats.elevationProfile.pointElevation}m ASL) and slope (${stats.elevationProfile.slopePercent}%), using professional geohazard terminology (e.g. "riparian catchment", "siltation backwater", "runoff coefficient").
2. Provide a rigorous, RAG-based "reasoning" narrative. Explain why this risk rating is appropriate, cite the calculated human exposure (${stats.estimatedPeopleExposed} people) and physical footprint parameters, and draw historical connections to known regional flood mechanics (e.g. Weija dam water release, Accra June 3rd storm sewer overcapacity, Akosombo spillage of 2023). Analyze how the local terrain slope (${stats.elevationProfile.slopePercent}%) and point elevation (${stats.elevationProfile.pointElevation}m ASL) impact runoff speed or water pooling behaviors. Critically assess how the active simulated climate scenario (${stats.selectedScenario?.name || "Standard Baseline"}) multiplies or aggravates the vulnerability of residents and infrastructure. Keep it grounded on the verified data.
3. Formulate 4-5 highly actionable, non-generic and site-specific "recommendations" matching this risk profile under the chosen climate scenario. Consider the local population density, building density, and topography/slope (e.g. soil stabilization for slopes, raised foundation plinths for basins) in your strategy.
4. Provide standard "citations" for data sources. Attribute the flood zones map to 'Ghana Hydrological Services Department (GHSD)', population density to 'WorldPop', and infrastructure to 'OpenStreetMap / Humanitarian OpenStreetMap Team (HOT)'.

Return the result STRICTLY as a JSON object with the requested properties or schema.`;

  const maxAttempts = 3;
  let lastErrorInfo: ReturnType<typeof extractApiErrorInfo> | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: AI_MODEL,
        contents: prompt,
        config: {
          responseMimeType: "application/json",
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: {
                type: Type.STRING,
                description: "A professional 2-3 sentence overview of the location's risk profile.",
              },
              reasoning: {
                type: Type.STRING,
                description: "Detailed, authoritative analysis linking coordinates, calculated statistics, terrain properties, elevation, slope, and Ghana-specific historical flood events.",
              },
              recommendations: {
                type: Type.ARRAY,
                items: { type: Type.STRING },
                description: "Specific flood mitigation or disaster planning recommendations adjusted for local population density, structural assets, and terrain slope.",
              },
              citations: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    name: { type: Type.STRING },
                    dataset: { type: Type.STRING },
                    attribution: { type: Type.STRING },
                    link: { type: Type.STRING },
                  },
                  required: ["name", "dataset", "attribution"],
                },
              },
            },
            required: ["summary", "reasoning", "recommendations", "citations"],
          },
        },
      });

      const parsedResponse = JSON.parse((response.text ?? "{}").trim()) as RiskAnalysisAiResponse;
      setCachedAssessment(cacheKey, parsedResponse);
      return { ai: parsedResponse, aiError: null };
    } catch (error) {
      lastErrorInfo = extractApiErrorInfo(error);

      const isTransient =
        !lastErrorInfo.isDailyQuota &&
        (lastErrorInfo.status === 429 ||
          lastErrorInfo.status === 500 ||
          lastErrorInfo.status === 503 ||
          lastErrorInfo.code === "GEMINI_API_ERROR");

      if (isTransient && attempt < maxAttempts) {
        const delayMs = 600 * Math.pow(2, attempt - 1);
        await sleep(delayMs);
        continue;
      }
      break;
    }
  }

  return {
    ai: null,
    aiError: {
      code: lastErrorInfo?.code || "GEMINI_API_ERROR",
      status: lastErrorInfo?.status,
      message: lastErrorInfo?.message || "Unable to generate AI risk assessment right now. Please try again shortly.",
    },
  };
}
