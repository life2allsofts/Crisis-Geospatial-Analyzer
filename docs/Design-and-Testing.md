# Design and Testing Documentation — Ghana Crisis Geospatial Analyzer

**Author:** Isaac Tetteh-Apotey  
**Version:** v2.4.2  
**Last Updated:** December 12, 2026  

---

## 1. Executive Summary

The **Ghana Crisis Geospatial Analyzer** is a full-stack geospatial intelligence, flood-hazard assessment, and emergency evacuation planning platform tailored to Ghanaian hydrology, urban infrastructure, and civil defense workflows (NADMO / Ghana Hydrological Services Department). Built with a React 19 + TypeScript + Tailwind CSS v4 frontend, a Leaflet interactive mapping workspace, and an Express + TypeScript backend integrated with the Google `@google/genai` SDK (`gemini-4-hydrogen`), the system evaluates coordinate-level flood risk in real time.

Key capabilities include:
- **Dual Coordinate Ingestion**: Supports both WGS84 decimal degrees (`lat, lng`) and Ghana National Grid (UTM Zone 30N Easting/Northing) projections, plus click-to-analyze map interaction and curated Ghanaian floodplain presets.
- **Digital Elevation Model (DEM) & Hydrological Exposure**: Computes point elevation (meters ASL), terrain slope percentage, compass aspect, and 1D elevation cross-sections alongside WorldPop-aligned population exposure, OpenStreetMap building/road impact estimates, and climate scenario multipliers.
- **RAG-Grounded Gemini Intelligence**: Combines geospatial metrics, historical flood mechanics (e.g., Odaw/June 3rd, Weija Dam, Akosombo/Bagre Dam spillways), and terrain profiles into structured JSON risk reports (`summary`, `reasoning`, `recommendations`, `citations`), backed by an in-memory LRU cache, exponential backoff retries, and clean error propagation.
- **NADMO Safe Havens & Evacuation Routing**: Ranks nearby certified shelters using a weighted distance + elevation safety score (`smartScore`), with optional map overlays and OSRM pedestrian routing + elevation hazard alerts.
- **Offline-Ready Automated Testing & CI/CD**: Ships with self-contained test suites (`node:test`, `tsx`, `supertest`) and multi-stage GitHub Actions / Docker deployment workflows targeting Hugging Face Spaces.

---

## 2. Architecture Diagrams (Mermaid)

### 2.1 High-Level System Architecture

```mermaid
flowchart TB
    subgraph Client["Frontend SPA (React 19 + Vite + Tailwind CSS v4)"]
        UI["App.tsx (State Router & Theme Engine)"]
        Nav["NavigationMenuBar (Map Layers, Presets, Scenarios, Safe Haven Toggle)"]
        Map["MapView (Leaflet Fullscreen Map: OSM / Topo / Satellite / Dark)"]
        Drawers["GeospatialToolsDrawer & DeveloperDrawer & InteractiveUserGuide"]
        Results["ResultsDisplay (Metrics, AI Report, Action Plan, Safe Havens, Timeline, PDF)"]
        UtilsFE["geoUtils.ts (UTM 30N) / apiClient.ts / pdfGenerator.tsx"]

        UI --> Nav
        UI --> Map
        UI --> Drawers
        UI --> Results
        Results --> UtilsFE
    end

    subgraph Server["Backend Engine (Express + TypeScript)"]
        Entry["server.ts (Port 3000 / 7860 + Vite Middleware / Static Dist)"]
        Router["backend/api/routes.ts (/api/*)"]
        Geo["backend/core/geospatial.ts (Haversine, Exposure, Severity)"]
        Haven["backend/core/safe_haven.ts (Smart Shelter Ranking)"]
        Route["backend/core/escape_route.ts (OSRM + Interpolation Fallback)"]
        RAG["backend/core/rag_retriever.ts (Nearest Basin Context)"]
        LLM["backend/core/llm_service.ts (Gemini 4 Hydrogen + Cache + Retries)"]

        Entry --> Router
        Router --> Geo
        Router --> Haven
        Router --> Route
        Geo --> Haven
        Router --> LLM
        LLM --> RAG
    end

    subgraph Data["Static Geospatial & Hydrological Datasets"]
        FloodZones["ghana_flood_zones.ts"]
        DEM["elevation.ts (IDW + Fractal DEM)"]
        Scenarios["climate_scenarios.ts"]
        HavensData["safe_havens.ts (216 Districts)"]
        History["historical_floods.ts (2015–2025)"]
    end

    subgraph External["External Services"]
        Tiles["Map Tiles (OpenStreetMap / OpenTopoMap / ESRI / Carto Dark)"]
        OSRM["OSRM Public Foot Routing API"]
        Gemini["Google Gemini API (@google/genai)"]
    end

    UtilsFE -- "REST JSON (/api/*)" --> Entry
    Map -- "Tile Requests" --> Tiles
    Route -- "HTTP GET (3.5s timeout)" --> OSRM
    LLM -- "HTTPS generateContent" --> Gemini
    Geo --> FloodZones
    Geo --> DEM
    Geo --> Scenarios
    Haven --> HavensData
    Haven --> DEM
    Router --> History
```

### 2.2 Coordinate Analysis & AI Risk Pipeline Sequence

```mermaid
sequenceDiagram
    actor User
    participant FE as React Frontend (App.tsx)
    participant API as Express Router (/api/analyze)
    participant Geo as Geospatial Engine (geospatial.ts)
    participant DEM as Elevation Model (elevation.ts)
    participant LLM as Gemini Service (llm_service.ts)
    participant Gemini as Google Gemini API (gemini-4-hydrogen)

    User->>FE: Clicks map, picks preset, or submits UTM 30N / WGS84
    FE->>API: POST /api/analyze { latitude, longitude, bufferRadius, scenarioId }
    API->>API: Validate bounds (-90..90, -180..180, 500..10000m) & Ghana bbox
    API->>Geo: performGeospatialAnalysis(lat, lng, radius, scenarioId)
    Geo->>DEM: getElevationProfile(lat, lng, radius)
    DEM-->>Geo: pointElevation, slopePercent, aspect, profilePoints
    Geo-->>API: GeospatialAnalysisResult (severity, exposure, safeHavens)

    API->>LLM: generateAiRiskAssessment(geoAnalysis)
    alt Cache Hit (lat|lng|radius|scenario)
        LLM-->>API: { ai: cachedReport, aiError: null }
    else Cache Miss
        LLM->>Gemini: models.generateContent (JSON schema)
        alt Success
            Gemini-->>LLM: Structured JSON (summary, reasoning, recommendations, citations)
            LLM-->>API: { ai: parsedReport, aiError: null }
        else Transient 5xx / Short Rate Limit
            LLM->>LLM: Exponential backoff retry (up to 3 attempts)
        else Missing Key / 403 / 429 Daily Quota
            LLM-->>API: { ai: null, aiError: { code, status, message } }
        end
    end

    API-->>FE: 200 OK { success, isInGhana, analysis, ai, aiError }
    FE->>User: Renders Leaflet overlays, metrics, and AI report or actionable error banner
```

### 2.3 Evacuation Routing & Safe Haven Selection Flow

```mermaid
flowchart LR
    A[Target Coordinates] --> B[findNearestSafeHavens]
    B --> C[Compute Haversine Distance & Elevation per Shelter]
    C --> D["Calculate smartScore = 0.6*DistanceScore + 0.4*ElevationScore + 15 (Same District)"]
    D --> E[Sort Descending & Return Top Havens]
    E --> F[calculateEscapeRoute]
    F --> G{OSRM API responds < 3.5s?}
    G -- Yes --> H[Use OpenStreetMap Pedestrian Geometry]
    G -- No / Offline --> I[15-Point Linear Interpolation Fallback]
    H --> J[Downsample to <= 30 Points]
    I --> J
    J --> K[Sample DEM Elevation & Flood Zone Crossings]
    K --> L[Generate EscapeRouteProfile & Safety Alert]
```

### 2.4 CI/CD & Container Deployment Pipeline

```mermaid
flowchart LR
    Push["Git Push / PR (main, develop)"] --> TestJob["Stage 1: Test & Validate"]
    subgraph TestJob["Stage 1: Test & Validate (Ubuntu + Node 20)"]
        T1["npm install --include=optional + @tailwindcss/oxide verification"]
        T2["npx tsc --noEmit --skipLibCheck"]
        T3["npx tsx tests/geospatial.test.ts"]
        T4["npx tsx tests/llm.test.ts"]
        T5["npx tsx tests/api.test.ts"]
        T1 --> T2 --> T3 --> T4 --> T5
    end
    TestJob --> BuildJob["Stage 2: Build Application"]
    subgraph BuildJob["Stage 2: Build Application"]
        B1["npm run build (Vite SPA + esbuild dist/server.cjs)"]
        B2["Verify dist/ & Upload Artifacts"]
        B1 --> B2
    end
    BuildJob -- "main branch push" --> DeployJob["Stage 3: Deploy to Hugging Face Spaces"]
    subgraph DeployJob["Stage 3: Docker & HF Spaces"]
        D1["Sync repo + Write runtime .env + Multi-stage Dockerfile (Port 7860)"]
        D2["Push to Hugging Face Space"]
        D1 --> D2
    end
```

---

## 3. Project Structure

```text
.
├── .env.example
├── .gitignore
├── .github/
│   └── workflows/
│       └── ci-cd.yml
├── Dockerfile
├── README.md
├── index.html
├── metadata.json
├── package.json
├── package-lock.json
├── server.ts
├── tsconfig.json
├── vite.config.ts
├── public/
│   └── favicon.svg
├── docs/
│   └── Desing-and-Testing.md
├── backend/
│   ├── api/
│   │   ├── index.ts
│   │   └── routes.ts
│   ├── core/
│   │   ├── escape_route.ts
│   │   ├── geospatial.ts
│   │   ├── index.ts
│   │   ├── llm_service.ts
│   │   ├── rag_retriever.ts
│   │   └── safe_haven.ts
│   └── data/
│       ├── climate_scenarios.ts
│       ├── elevation.ts
│       ├── ghana_flood_zones.ts
│       ├── historical_floods.ts
│       ├── index.ts
│       └── safe_havens.ts
├── frontend/
│   └── src/
│       ├── App.tsx
│       ├── index.css
│       ├── main.tsx
│       ├── types.ts
│       ├── components/
│       │   ├── AppLogo.tsx
│       │   ├── ControlPanel.tsx
│       │   ├── DeveloperDrawer.tsx
│       │   ├── EscapeRoute.tsx
│       │   ├── GeospatialToolsDrawer.tsx
│       │   ├── InteractiveUserGuide.tsx
│       │   ├── MapView.tsx
│       │   ├── NavigationMenuBar.tsx
│       │   ├── ResultsDisplay.tsx
│       │   ├── SafeHavens.tsx
│       │   ├── TimelineChart.tsx
│       │   └── index.ts
│       └── utils/
│           ├── apiClient.ts
│           ├── geoUtils.ts
│           ├── index.ts
│           └── pdfGenerator.tsx
└── tests/
    ├── api.test.ts
    ├── geospatial.test.ts
    └── llm.test.ts
```

---

## 4. Detailed File-by-File Explanation

### 4.1 Root Configuration, Build & Deployment Files

| File Path | Purpose & Responsibilities |
| :--- | :--- |
| **`package.json`** | Defines npm scripts (`dev`, `build`, `start`, `clean`, `lint`, `test`), runtime dependencies (`@google/genai`, `express`, `react`, `recharts`, `jspdf`, `@react-pdf/renderer`, `lucide-react`, `motion`), dev tools (`tsx`, `typescript`, `vite`, `esbuild`, `supertest`), and cross-platform `@tailwindcss/oxide-*` `optionalDependencies`. |
| **`package-lock.json`** | Locks deterministic dependency resolution across local machines, CI runners, and Docker builds. |
| **`tsconfig.json`** | TypeScript compiler configuration (`ES2022`, `ESNext`, `bundler` resolution, `react-jsx`, `allowImportingTsExtensions`, `noEmit`) used by `tsc --noEmit` across frontend, backend, and tests. |
| **`vite.config.ts`** | Configures Vite with `@tailwindcss/vite` ordered before `@vitejs/plugin-react`, sets the `@` path alias, and configures HMR behavior (`DISABLE_HMR`). |
| **`server.ts`** | Express server entry point. Loads `.env`, mounts `/api` routes, attaches `vite.middlewares` in development, and serves the compiled `dist/` SPA bundle with fallback routing in production. |
| **`index.html`** | HTML entry document loading the custom `/favicon.svg`, Google Fonts (`Inter`, `JetBrains Mono`, `Space Grotesk`), Leaflet CSS/JS CDN assets, and the React entrypoint (`/frontend/src/main.tsx`). |
| **`metadata.json`** | Application manifest declaring the app name, description, and `MAJOR_CAPABILITY_SERVER_SIDE_GEMINI_API` capability flag. |
| **`.env.example`** | Template documenting required/optional environment variables (`GEMINI_API_KEY`, `NODE_ENV`, `PORT`, `CORS_ORIGINS`, `LOG_LEVEL`, `DATA_PATH`) with no secrets committed. |
| **`.gitignore`** | Excludes `node_modules`, build artifacts (`dist/`), environment files (`.env`), and local OS/editor files from version control. |
| **`Dockerfile`** | Multi-stage Docker build (`node:20-bookworm-slim`) that resolves Linux `@tailwindcss/oxide` native bindings, runs `npm run build`, installs production dependencies into a non-root user image, configures healthcheck, and serves port `7860` for Hugging Face Spaces. |
| **`.github/workflows/ci-cd.yml`** | Three-stage GitHub Actions workflow: Stage 1 runs TypeScript checks and the three `tsx` test suites (`geospatial`, `llm`, `api`); Stage 2 compiles `dist/`; Stage 3 syncs and deploys to Hugging Face Spaces on `main` pushes. |
| **`README.md`** | Project overview, quick-start instructions, architecture overview, and deployment badge links. |
| **`public/favicon.svg`** | Static vector favicon matching the application's shield, flood-wave, and geospatial beacon identity. |
| **`docs/Desing-and-Testing.md`** | This technical design, architecture, challenge log, and testing guide. |

### 4.2 Backend API Layer (`backend/api/`)

| File Path | Purpose & Responsibilities |
| :--- | :--- |
| **`backend/api/index.ts`** | Barrel module re-exporting `apiRouter` as `router` for clean server imports. |
| **`backend/api/routes.ts`** | Express router exposing `POST /api/analyze` (coordinate/radius validation, Ghana boundary detection, geospatial calculation, and Gemini AI risk assessment with error propagation), `GET /api/safe-havens`, `GET /api/escape-route`, `GET /api/historical-events`, and `GET /api/health`. |

### 4.3 Backend Core Engines (`backend/core/`)

| File Path | Purpose & Responsibilities |
| :--- | :--- |
| **`backend/core/index.ts`** | Barrel export aggregating `geospatial`, `llm_service`, `rag_retriever`, `escape_route`, and `safe_haven`. |
| **`backend/core/geospatial.ts`** | Core GIS computation engine: Haversine distance calculations, flood-zone intersection/proximity checks, Gaussian city-decay WorldPop population density modeling, OSM building/road exposure estimates, displacement projection, DEM integration, and multi-factor risk severity classification (`LOW` to `CRITICAL`). |
| **`backend/core/llm_service.ts`** | Server-side `@google/genai` integration targeting `gemini-4-hydrogen`. Constructs the hydrological RAG prompt, enforces strict JSON schema output, caches up to 100 coordinate/scenario assessments in memory, retries transient 5xx/rate-limit errors with exponential backoff, and classifies API/quota/key failures into structured `AiServiceError` responses. |
| **`backend/core/rag_retriever.ts`** | Retrieves the geographically closest Ghanaian flood basin and formats its regional, descriptive, and historical context for LLM grounding. |
| **`backend/core/safe_haven.ts`** | Evaluates all NADMO shelters against target coordinates using Haversine proximity, DEM elevation safety scoring, and same-district priority weighting (`smartScore`). |
| **`backend/core/escape_route.ts`** | Queries the OSRM pedestrian routing API (with a 3.5-second abort timeout and 15-point linear interpolation fallback), downsamples route geometry to `<= 30` points, overlays DEM elevations and flood-zone crossings, and generates route safety alerts. |

### 4.4 Backend Hydrological & Spatial Datasets (`backend/data/`)

| File Path | Purpose & Responsibilities |
| :--- | :--- |
| **`backend/data/index.ts`** | Barrel module exporting flood zones, climate scenarios, and elevation helpers. |
| **`backend/data/ghana_flood_zones.ts`** | Curated registry of major Ghanaian floodplains (e.g., Korle Lagoon/Odaw Basin, Alajo/Circle, Mallam-Gbawe, Mepe Lower Volta, Kumasi Aboabo, Bolgatanga White Volta) with coordinates, hazard radii, severity ratings, and historical context. |
| **`backend/data/elevation.ts`** | Mathematical Digital Elevation Model (DEM) for Ghana using Inverse Distance Weighting (IDW) over regional reference landmarks plus terrain wave modulation to compute point elevation, slope gradient/percentage, compass aspect, and 1D cross-sectional profiles. |
| **`backend/data/climate_scenarios.ts`** | Defines four rainfall/climate simulation presets (`baseline`, `heavy_monsoon`, `dam_spillway`, `super_cell`) with `rainfallFactor`, `radiusMultiplier`, and `displacementCoef` multipliers. |
| **`backend/data/safe_havens.ts`** | Comprehensive dataset of NADMO-certified emergency shelters spanning all 16 regions and 216 districts of Ghana, including coordinates, facility type, capacity, contact info, and evacuation routes. |
| **`backend/data/historical_floods.ts`** | Structured chronological registry (2015–2025) of major Ghanaian flood disasters (e.g., June 3rd 2015, Bagre Dam spillages, Akosombo 2023 spillage) with displacement counts, fatalities, triggers, and regional tags. |

### 4.5 Frontend Core & Utilities (`frontend/src/` & `frontend/src/utils/`)

| File Path | Purpose & Responsibilities |
| :--- | :--- |
| **`frontend/src/main.tsx`** | React 19 root mount bootstrapping `<App />` into `#root` and importing global CSS. |
| **`frontend/src/index.css`** | Global stylesheet using Tailwind CSS v4 (`@import "tailwindcss";`) along with custom scrollbar and Leaflet layer rules. |
| **`frontend/src/types.ts`** | Shared TypeScript interfaces and frontend constants (`GHANA_PRESETS`, `CLIMATE_SCENARIOS`, `GeospatialStats`, `AiRiskResponse`, `AiServiceError`, `EscapeRouteProfile`, `MapTileStyle`). |
| **`frontend/src/App.tsx`** | Top-level application state orchestrator managing coordinates, UTM/WGS84 mode, climate scenarios, map tile style (defaulting to OpenStreetMap `streets`), Safe Havens visibility toggle (default `false`), dual hamburger drawers, interactive guide, color themes, and view routing (`map` vs focused analytical screens). |
| **`frontend/src/utils/index.ts`** | Barrel export for `geoUtils` and `apiClient`. |
| **`frontend/src/utils/geoUtils.ts`** | Implements Transverse Mercator projection (`utm30NToLatLng`) for Ghana National Grid (UTM Zone 30N) to WGS84 decimal degrees and Ghana bounding-box validation (`isCoordinateInGhana`). |
| **`frontend/src/utils/apiClient.ts`** | Typed HTTP client helpers (`clearcacheAndFetchApi`, `fetchHealthStatus`, `fetchEscapeRoute`) communicating with `/api/*`. |
| **`frontend/src/utils/pdfGenerator.tsx`** | Client-side NADMO Disaster Bulletin PDF generator built with `@react-pdf/renderer`, formatting risk ratings, exposure metrics, AI summaries, recommendations, and timestamps into downloadable multi-page A4 reports. |

### 4.6 Frontend UI Components (`frontend/src/components/`)

| File Path | Purpose & Responsibilities |
| :--- | :--- |
| **`frontend/src/components/index.ts`** | Central export barrel for all UI components. |
| **`frontend/src/components/AppLogo.tsx`** | Custom SVG shield, flood-wave, and beacon emblem rendered in the application header and drawers. |
| **`frontend/src/components/NavigationMenuBar.tsx`** | Sticky zero-gap sub-header hosting the Geospatial Tools drawer trigger, live Threat/Target status pill, Map Base Layer selector (`OpenStreetMap`, `Topo Map`, `Satellite`, `Dark Map`), `Safe Havens & Route` toggle, Presets dropdown, and Climate Scenarios dropdown. |
| **`frontend/src/components/MapView.tsx`** | Fullscreen Leaflet interactive map (`ResizeObserver`-synchronized) rendering active target markers, buffer rings, 17 reference hazard overlays, optional Safe Haven pins and animated evacuation routes, and a collapsible bottom-left Hazard Legend aligned with Leaflet attribution controls. |
| **`frontend/src/components/ControlPanel.tsx`** | Coordinate entry form supporting WGS84/UTM-30N switching, floodplain presets, climate scenario selection, and buffer radius sliders (`500m–10000m`). |
| **`frontend/src/components/GeospatialToolsDrawer.tsx`** | Left slide-over drawer housing `ControlPanel` and quick screen navigation links. |
| **`frontend/src/components/DeveloperDrawer.tsx`** | Right slide-over drawer displaying author/developer metadata (Isaac Tetteh-Apotey), version info (`v2.4.2`), theme/dark-mode controls, Interactive Guide trigger, and emergency hotlines. |
| **`frontend/src/components/InteractiveUserGuide.tsx`** | Non-blocking bottom-right walkthrough overlay enabling step-by-step live actions (loading presets, converting UTM coordinates, toggling safe havens, switching climate scenarios) without blurring or locking the map. |
| **`frontend/src/components/ResultsDisplay.tsx`** | Multi-view analytical dashboard displaying risk severity banners, exposure & terrain elevation charts, Gemini AI report (with `aiError` alert card + retry button), interactive mitigation checklists, scientific source attributions, and PDF export triggers. |
| **`frontend/src/components/SafeHavens.tsx`** | Displays ranked NADMO safe havens with distance, elevation, smart score badges, route initiation buttons, and regional NADMO emergency hotline directories. |
| **`frontend/src/components/EscapeRoute.tsx`** | Visualizes pedestrian evacuation route distance, walk time, lowest elevation warnings, hazard-crossing alerts, and a Recharts elevation profile along the path. |
| **`frontend/src/components/TimelineChart.tsx`** | Recharts-powered visualization of Ghana historical flood events (2015–2025) with regional and temporal filtering. |

### 4.7 Automated Test Suites (`tests/`)

| File Path | Purpose & Responsibilities |
| :--- | :--- |
| **`tests/geospatial.test.ts`** | Unit tests for Haversine math, flood-zone intersections, climate scenario scaling, DEM elevation profiles, Safe Haven `smartScore` sorting, RAG context retrieval, UTM 30N coordinate projection, and offline escape route fallback. |
| **`tests/llm.test.ts`** | Unit tests for `generateAiRiskAssessment` and `extractApiErrorInfo`: missing API key handling, structured JSON parsing, in-memory cache hits, transient 503 exponential backoff retry, daily 429 quota fast-fail, and 403/404 classification. |
| **`tests/api.test.ts`** | Supertest integration tests verifying Express routes (`/api/health`, `/api/analyze`, `/api/safe-havens`, `/api/escape-route`, `/api/historical-events`), input validation (`400`/`404`), Ghana bounds flagging, and clean AI error propagation. |

---

## 5. Engineering Challenges & How They Were Fixed

| # | Challenge Encountered | Root Cause | Resolution Implemented |
| :--- | :--- | :--- | :--- |
| **1** | **CI/CD & Docker Build Crash (`Cannot find native binding` for `@tailwindcss/oxide`)** | Cross-platform `npm ci` / `package-lock.json` generated on macOS omitted Linux GNU native binaries (`npm/cli#4828`), breaking `vite build` on Ubuntu GitHub Actions runners and Linux Docker containers. | Added cross-platform `@tailwindcss/oxide-*` entries to `optionalDependencies` in `package.json`, switched CI and `Dockerfile` installs to `npm install --include=optional` with explicit Linux binding verification, and verified binding load before `npm run build`. |
| **2** | **Vite CSS `@import` / PostCSS Parse Failure** | Placing external Google Fonts `@import` directives inside `frontend/src/index.css` alongside Tailwind v4 `@import "tailwindcss";` and ordering `react()` before `tailwindcss()` caused PostCSS parser errors on CommonJS exports. | Moved Google Fonts `<link>` tags into `index.html`, kept `frontend/src/index.css` cleanly on `@import "tailwindcss";`, and ordered `tailwindcss()` before `react()` in `vite.config.ts`. |
| **3** | **Gemini API Free-Tier Quota Exhaustion (`429 RESOURCE_EXHAUSTED`) & Silent Fallback** | `backend/core/llm_service.ts` used an older `@google/genai` SDK (`^2.4.0`) and `gemini-3.5-flash` (mapped to a 20 req/day quota), logged noisy `console.warn` stack dumps, and masked errors with hardcoded fallback text. | Upgraded `@google/genai` to `^3.9.0`, switched to `gemini-4-hydrogen`, added a 100-entry in-memory cache + exponential backoff for transient errors, removed simulated fallback text, and propagated structured `aiError` payloads to `ResultsDisplay.tsx` with clear `Settings > Secrets` guidance and a retry button. |
| **4** | **Unresponsive Navigation Dropdowns & Layout Gaps** | Applying `overflow-x-auto` to the parent navigation flex bar clipped absolute dropdown menus (`Presets`, `Scenarios`, `Map Style`), and spacing between header, nav bar, and map wasted viewport height. | Isolated overflow to the left status container, raised dropdown z-index (`z-[100]`) with `stopPropagation`, anchored `NavigationMenuBar` sticky at `top-[56px]` with zero gap, and added a `ResizeObserver` on `MapView` so the Leaflet map fills 100% of the remaining viewport. |
| **5** | **UI Visual Clutter & Blocking Walkthrough Blur** | Drawers and the Interactive Guide blurred the screen, Safe Havens/routes rendered by default cluttering the map, and the Hazard Legend floated misaligned. | Made Safe Havens & escape routes opt-in via a nav toggle (`showSafeHavens` default `false`), removed backdrop blur during the floating guide so the map stays clickable, and aligned the collapsible Hazard Legend cleanly at `bottom-0 left-0` inline with Leaflet's bottom attribution bar. |
| **6** | **Base Map Layer Defaults & Topographic Terrain Visibility** | Defaulting to Carto Dark Matter reduced daylight readability, Carto Positron was redundant, and flood terrain analysis lacked elevation contours. | Set **OpenStreetMap (`streets`)** as the application default across `App.tsx` and `MapView.tsx`, removed Carto Positron (`light`), and added **Topo Map (`OpenTopoMap`)** with `maxNativeZoom: 17` / `maxZoom: 19` scaling and accurate per-layer attribution. |
| **7** | **External OSRM Routing Timeouts & Offline Resilience** | Public OSRM foot routing requests can time out or fail in restricted networks, stalling evacuation route rendering. | Implemented an `AbortController` 3.5-second timeout in `backend/core/escape_route.ts` with a deterministic 15-point linear interpolation fallback so route elevation profiles and hazard-crossing alerts always render reliably. |

---

## 6. Testing Strategy & Running Locally

### 6.1 Test Suite Coverage

All automated tests are built with Node's native test runner (`node:test` + `node:assert/strict`) executed via `tsx`, and `supertest` for HTTP endpoint verification. Tests are **100% deterministic and offline-safe**: external network calls (`OSRM` `fetch` and `GoogleGenAI` client requests) are stubbed or controlled within the test cases so running tests locally after unzipping never requires paid quotas or external network access.

- **`tests/geospatial.test.ts` (9 tests)**: Haversine distance accuracy, Alajo/Circle critical zone intersection, `super_cell` scenario scaling, remote inland low-risk bounds, DEM elevation/slope/aspect profile bounds, `smartScore` Safe Haven ranking order, RAG context lookup, Ghana UTM 30N (`808580E, 618440N`) to WGS84 conversion, and OSRM offline interpolation fallback.
- **`tests/llm.test.ts` (5 tests)**: Missing `GEMINI_API_KEY` error response, structured JSON parsing + in-memory cache hit verification, transient 503 exponential backoff retry recovery, immediate halt on daily 429 `RESOURCE_EXHAUSTED` quota errors, and 403/404 error extraction.
- **`tests/api.test.ts` (7 tests)**: Full Express router integration tests for `GET /api/health`, `POST /api/analyze` (valid Ghana coordinates, out-of-Ghana flag, 400 validation errors, clean `aiError` propagation), `GET /api/safe-havens`, `GET /api/escape-route` (200/400/404), and `GET /api/historical-events` (region and year filters).

### 6.2 Local Verification Commands

After extracting the project archive on your local machine (Node.js 20+ required):

```bash
# 1. Install dependencies
npm install

# 2. Run TypeScript type checks
npm run lint

# 3. Run all 21 automated tests (Geospatial, LLM, and API routes)
npm test

# 4. Build the production frontend & server bundle
npm run build
```

You can also run each test suite individually (matching `.github/workflows/ci-cd.yml`):

```bash
npx tsx tests/geospatial.test.ts
npx tsx tests/llm.test.ts
npx tsx tests/api.test.ts
```
