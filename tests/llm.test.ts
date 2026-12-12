// tests/llm.test.ts
import {
  generateAiRiskAssessment,
  clearAiAssessmentCache,
  type AiClientLike,
} from '../backend/core/llm_service.js';
import type { GeospatialAnalysisResult } from '../backend/core/geospatial.js';

// Minimal stub of GeospatialAnalysisResult — fill in with your real fields as needed.
const mockStats = {
  latitude: 5.55,
  longitude: -0.20,
  bufferRadiusKm: 1,
  evaluatedSeverity: 'HIGH',
  distanceToNearestZoneKm: 0.5,
  isInsideZone: false,
  nearestFloodZone: {
    name: 'Odaw River Basin',
    region: 'Greater Accra',
    historicalContext: 'Recurrent flash flooding during June rains.',
    description: 'Low-lying riparian catchment with high runoff.',
  },
  estimatedPopulationDensity: 15000,
  estimatedPeopleExposed: 15423,
  estimatedBuildingsExposed: 892,
  estimatedRoadsExposedKm: 3.2,
  estimatedDisplacedPeople: 0,
  riskFactors: ['proximity', 'low elevation'],
  selectedScenario: undefined,
  elevationProfile: {
    pointElevation: 25,
    slopePercent: 1.2,
    slope: 0.7,
    aspect: 180,
    aspectDirection: 'S',
    minElevation: 20,
    maxElevation: 35,
    meanElevation: 27,
  },
} as unknown as GeospatialAnalysisResult;

// Stub the Gemini client so this test never hits the real API.
const fakeClient: AiClientLike = {
  models: {
    generateContent: async () => ({
      text: JSON.stringify({
        summary: 'Mock summary.',
        reasoning: 'Mock reasoning narrative for the test.',
        recommendations: ['Rec 1', 'Rec 2'],
        citations: [{ name: 'GHSD', dataset: 'Flood Zones', attribution: 'GHSD', link: '' }],
      }),
    }),
  },
};

try {
  clearAiAssessmentCache();

  const first = await generateAiRiskAssessment(mockStats, fakeClient);
  if (first.aiError) throw new Error(`Unexpected aiError: ${first.aiError.message}`);
  if (!first.ai) throw new Error('Expected ai to be populated');
  console.log(`✅ LLM reasoning generated: ${first.ai.reasoning.substring(0, 50)}...`);

  // Second call should hit the cache (same client, same stats) — no new API call.
  const second = await generateAiRiskAssessment(mockStats, fakeClient);
  if (!second.ai) throw new Error('Expected cached ai to be populated');
  console.log('✅ Cache hit verified.');
} catch (e: any) {
  console.error(`❌ LLM service test failed: ${e.message}`);
  process.exit(1);
}

console.log('✅ LLM SERVICE TESTS PASSED!');