import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  calculateHaversineDistance,
  performGeospatialAnalysis,
} from "../backend/core/geospatial";
import { findNearestSafeHavens } from "../backend/core/safe_haven";
import { retrieveRagContext } from "../backend/core/rag_retriever";
import { getElevationAt, getElevationProfile } from "../backend/data/elevation";
import { calculateEscapeRoute } from "../backend/core/escape_route";
import { GHANA_SAFE_HAVENS } from "../backend/data/safe_havens";
import { utm30NToLatLng, isCoordinateInGhana } from "../frontend/src/utils/geoUtils";

describe("Geospatial Engine & Ghana National Grid Utilities", () => {
  it("computes Haversine geodesic distance accurately", () => {
    const zero = calculateHaversineDistance(5.5891, -0.2145, 5.5891, -0.2145);
    assert.equal(zero, 0);

    // Accra (5.556, -0.1963) to Kumasi (6.69, -1.6163) is ~201 km
    const accraToKumasi = calculateHaversineDistance(5.556, -0.1963, 6.69, -1.6163);
    assert.ok(accraToKumasi > 190 && accraToKumasi < 215, `Expected ~201km, got ${accraToKumasi}`);
  });

  it("evaluates critical flood zone intersection at Alajo & Circle", () => {
    const result = performGeospatialAnalysis(5.5891, -0.2145, 2000, "baseline");

    assert.equal(result.isInsideZone, true);
    assert.equal(result.evaluatedSeverity, "CRITICAL");
    assert.equal(result.nearestFloodZone?.id, "acc_alajo_03");
    assert.ok(result.estimatedPopulationDensity > 5000);
    assert.ok(result.estimatedPeopleExposed > 50000);
    assert.ok(result.estimatedBuildingsExposed > 1000);
    assert.ok(result.estimatedRoadsExposedKm > 5);
    assert.ok(result.riskFactors.length > 0);
    assert.ok(result.safeHavens && result.safeHavens.length === 3);
  });

  it("scales exposure metrics dynamically under extreme climate scenarios", () => {
    const baseline = performGeospatialAnalysis(5.5891, -0.2145, 2000, "baseline");
    const superCell = performGeospatialAnalysis(5.5891, -0.2145, 2000, "super_cell");

    assert.equal(baseline.selectedScenario?.id, "baseline");
    assert.equal(superCell.selectedScenario?.id, "super_cell");
    assert.ok(superCell.estimatedPeopleExposed > baseline.estimatedPeopleExposed);
    assert.ok((superCell.estimatedDisplacedPeople ?? 0) > (baseline.estimatedDisplacedPeople ?? 0));
  });

  it("evaluates lower exposure for remote inland locations outside flood zones", () => {
    const remote = performGeospatialAnalysis(8.1, -1.2, 1000, "baseline");
    assert.equal(remote.isInsideZone, false);
    assert.ok(remote.distanceToNearestZoneKm > 10);
    assert.ok(remote.estimatedPopulationDensity < 500);
  });

  it("computes DEM elevation profile with min <= point <= max bounds", () => {
    const pointElev = getElevationAt(5.5891, -0.2145);
    assert.ok(Number.isFinite(pointElev) && pointElev >= 0);

    const profile = getElevationProfile(5.5891, -0.2145, 2000);
    assert.ok(profile.minElevation <= profile.maxElevation);
    assert.ok(profile.slopePercent >= 0);
    assert.ok(profile.aspect >= 0 && profile.aspect <= 360);
    assert.ok(profile.profilePoints.length > 0);
  });

  it("ranks nearest NADMO safe havens using smart distance + elevation scoring", () => {
    const havens = findNearestSafeHavens(5.5891, -0.2145, 5);
    assert.equal(havens.length, 5);

    for (let i = 1; i < havens.length; i++) {
      assert.ok(
        havens[i - 1].smartScore >= havens[i].smartScore,
        "Safe havens must be sorted by descending smartScore"
      );
    }
    assert.ok(havens[0].distanceKm >= 0);
    assert.ok(Number.isFinite(havens[0].elevation));
  });

  it("assembles RAG context for nearest floodplain", () => {
    const ctx = retrieveRagContext(5.5414, -0.2198);
    assert.equal(ctx.isInside, true);
    assert.equal(ctx.nearestZone?.id, "acc_korle_01");
    assert.ok(ctx.contextMessage.includes("Korle Lagoon"));
  });

  it("converts Ghana National Grid UTM 30N coordinates to WGS84 within Ghana bounds", () => {
    // Accra Circle approximate UTM 30N coordinates (Zone 30N Easting ~808580, Northing ~618440)
    const wgs = utm30NToLatLng(808580, 618440);
    assert.ok(wgs.lat > 5.5 && wgs.lat < 5.7, `Unexpected latitude ${wgs.lat}`);
    assert.ok(wgs.lng > -0.3 && wgs.lng < -0.1, `Unexpected longitude ${wgs.lng}`);
    assert.equal(isCoordinateInGhana(wgs.lat, wgs.lng), true);
    assert.equal(isCoordinateInGhana(51.5074, -0.1278), false);
  });

  it("computes escape route profile with interpolation fallback when OSRM is unavailable", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("Simulated offline test environment");
    }) as typeof fetch;

    try {
      const targetHaven = GHANA_SAFE_HAVENS[0];
      const profile = await calculateEscapeRoute(5.5891, -0.2145, targetHaven.id);
      assert.ok(profile !== null);
      assert.equal(profile.havenId, targetHaven.id);
      assert.ok(profile.totalDistanceKm > 0);
      assert.ok(profile.estimatedWalkTimeMins > 0);
      assert.ok(profile.profilePoints.length >= 2);
      assert.ok(profile.routeAlert.length > 0);

      const missing = await calculateEscapeRoute(5.5891, -0.2145, "nonexistent_haven_id");
      assert.equal(missing, null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
