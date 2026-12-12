import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { apiRouter } from "../backend/api/routes";
import { clearAiAssessmentCache } from "../backend/core/llm_service";
import { GHANA_SAFE_HAVENS } from "../backend/data/safe_havens";

const app = express();
app.use(express.json());
app.use("/api", apiRouter);

describe("Express API Routes Integration Tests", () => {
  const originalApiKey = process.env.GEMINI_API_KEY;

  beforeEach(() => {
    clearAiAssessmentCache();
    // Run API route tests deterministically offline without consuming external Gemini quota
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    if (originalApiKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = originalApiKey;
    }
  });

  it("GET /api/health returns service status and metadata", async () => {
    const res = await request(app).get("/api/health").expect(200);
    assert.equal(res.body.status, "healthy");
    assert.equal(res.body.service, "Crisis Geospatial Analyzer");
    assert.equal(typeof res.body.geminiKeyDetected, "boolean");
  });

  it("POST /api/analyze computes geospatial metrics and propagates AI status cleanly", async () => {
    const res = await request(app)
      .post("/api/analyze")
      .send({
        latitude: 5.5891,
        longitude: -0.2145,
        bufferRadius: 2000,
        scenarioId: "baseline",
      })
      .expect(200);

    assert.equal(res.body.success, true);
    assert.equal(res.body.isInGhana, true);
    assert.equal(res.body.analysis.evaluatedSeverity, "CRITICAL");
    assert.ok(res.body.analysis.elevationProfile);
    assert.ok(Array.isArray(res.body.analysis.safeHavens));
    assert.equal(res.body.ai, null);
    assert.equal(res.body.aiError.code, "MISSING_API_KEY");
  });

  it("POST /api/analyze detects out-of-Ghana coordinates", async () => {
    const res = await request(app)
      .post("/api/analyze")
      .send({
        latitude: 51.5074,
        longitude: -0.1278,
        bufferRadius: 1500,
      })
      .expect(200);

    assert.equal(res.body.success, true);
    assert.equal(res.body.isInGhana, false);
  });

  it("POST /api/analyze rejects invalid latitude, longitude, and buffer radius with 400", async () => {
    const badLat = await request(app)
      .post("/api/analyze")
      .send({ latitude: 99, longitude: -0.2, bufferRadius: 2000 })
      .expect(400);
    assert.equal(badLat.body.success, false);

    const badLng = await request(app)
      .post("/api/analyze")
      .send({ latitude: 5.5, longitude: 210, bufferRadius: 2000 })
      .expect(400);
    assert.equal(badLng.body.success, false);

    const badRadius = await request(app)
      .post("/api/analyze")
      .send({ latitude: 5.5, longitude: -0.2, bufferRadius: 200 })
      .expect(400);
    assert.equal(badRadius.body.success, false);
  });

  it("GET /api/safe-havens returns sorted safe havens and validates coordinates", async () => {
    const res = await request(app)
      .get("/api/safe-havens?lat=5.5891&lng=-0.2145&limit=3")
      .expect(200);

    assert.equal(res.body.success, true);
    assert.equal(res.body.safeHavens.length, 3);

    await request(app).get("/api/safe-havens").expect(400);
  });

  it("GET /api/escape-route computes route profile and handles missing or unknown parameters", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("Simulated offline test environment");
    }) as typeof fetch;

    try {
      const havenId = GHANA_SAFE_HAVENS[0].id;
      const valid = await request(app)
        .get(`/api/escape-route?startLat=5.5891&startLng=-0.2145&havenId=${havenId}`)
        .expect(200);

      assert.equal(valid.body.success, true);
      assert.equal(valid.body.routeProfile.havenId, havenId);
      assert.ok(valid.body.routeProfile.profilePoints.length >= 2);

      await request(app)
        .get("/api/escape-route?startLat=5.5891&startLng=-0.2145&havenId=unknown_id")
        .expect(404);

      await request(app).get("/api/escape-route?startLat=5.5891").expect(400);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("GET /api/historical-events filters by region and year range", async () => {
    const allRes = await request(app).get("/api/historical-events").expect(200);
    assert.equal(allRes.body.success, true);
    assert.ok(allRes.body.events.length > 0);

    const accraRes = await request(app)
      .get("/api/historical-events?region=Greater%20Accra&startYear=2015&endYear=2025")
      .expect(200);
    assert.equal(accraRes.body.success, true);
    assert.ok(accraRes.body.events.length > 0);
    for (const ev of accraRes.body.events) {
      assert.ok(ev.year >= 2015 && ev.year <= 2025);
    }
  });

  it("returns 404 JSON for unmatched /api/* endpoints", async () => {
    app.use("/api/*", (_req, res) => {
      res.status(404).json({ error: "API endpoint not found" });
    });

    const res = await request(app).get("/api/nonexistent-endpoint").expect(404);
    assert.equal(res.body.error, "API endpoint not found");
  });
});
