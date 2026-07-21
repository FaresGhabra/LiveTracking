# Live Trip Tracking Service — Implementation Plan

**Stack:** NestJS (backend) + Flutter (driver & rider apps) + Redis + PostgreSQL
**Goal:** Real-time driver location streaming to riders during an active trip.

This plan is written as a sequential task list for an AI coding agent. Each phase should be completed and verified before moving to the next. Do not skip ahead — later phases depend on earlier ones being functional.

---

## Phase 0 — Project Setup

- [ ] Create a monorepo (or two separate repos) with:
  - `apps/api` — NestJS backend
  - `apps/driver_app` — Flutter driver app
  - `apps/rider_app` — Flutter rider app (can be a second flavor of the same Flutter app)
- [ ] Set up `.env` / config management (`@nestjs/config`) for DB, Redis, JWT secret, ports.
- [ ] Provision local dev infra via `docker-compose.yml`:
  - `postgres` (with PostGIS extension enabled)
  - `redis`
- [ ] Confirm `docker-compose up` boots Postgres + Redis and both are reachable from the NestJS app.

**Deliverable:** Empty NestJS app running, connected to Postgres and Redis, with `.env` loaded.

---

## Phase 1 — Data Layer

- [ ] Define TypeORM (or Prisma) entities:
  - `User` — id, name, role (`driver` | `rider`), email, password_hash
  - `Trip` — id, driver_id, rider_id, status (`requested`|`active`|`completed`|`cancelled`), origin (lat/lng), destination (lat/lng), started_at, ended_at, created_at
  - `LocationPing` — id, trip_id, lat, lng, heading, speed, recorded_at
- [ ] Write and run migrations.
- [ ] Add a repository/service layer for each entity (basic CRUD).
- [ ] Seed script: create a test driver, test rider, and one `requested` trip.

**Deliverable:** DB schema exists, migrations run cleanly, seed data present.

---

## Phase 2 — Auth Module

- [ ] Implement JWT-based auth (`@nestjs/jwt`, `passport-jwt`).
- [ ] Endpoints:
  - `POST /auth/register` (role: driver or rider)
  - `POST /auth/login` → returns JWT
- [ ] Add a `JwtAuthGuard` for REST routes.
- [ ] Add a WebSocket auth mechanism: verify JWT on socket handshake (`client.handshake.auth.token`), attach `userId` and `role` to the socket instance, reject connection if invalid.

**Deliverable:** Can register/login via Postman, get a token, and that token is verifiable both on REST calls and on a raw socket handshake.

---

## Phase 3 — Trip REST API

- [ ] `POST /trips` — rider creates a trip request (origin, destination). Status = `requested`.
- [ ] `PATCH /trips/:id/assign` — assign a driver to the trip (or auto-match, simplified for now).
- [ ] `PATCH /trips/:id/start` — driver starts trip. Status = `active`. Reject if driver isn't the assigned one.
- [ ] `PATCH /trips/:id/end` — driver ends trip. Status = `completed`.
- [ ] `GET /trips/:id` — returns trip details + last known location (read from Redis if trip is active, else last row from `location_ping`).
- [ ] Guard every mutation: only the trip's driver or rider can act on it.

**Deliverable:** Full trip lifecycle testable via REST calls (create → assign → start → end), with role-based authorization enforced.

---

## Phase 4 — WebSocket Gateway (core real-time layer)

- [ ] Create `TrackingGateway` using `@nestjs/websockets` + `socket.io`.
- [ ] Event: `joinTrip` (client → server)
  - Payload: `{ tripId }`
  - Server validates the connected user is a participant of that trip (driver or rider), then does `client.join('trip:' + tripId)`.
- [ ] Event: `locationUpdate` (client → server, driver only)
  - Payload: `{ tripId, lat, lng, heading, speed, ts }`
  - Server validates sender is the trip's assigned driver AND trip status is `active`.
  - Server writes latest position to Redis: `SET trip:{tripId}:last <json> EX 60`.
  - Server broadcasts to room: `server.to('trip:' + tripId).emit('locationUpdate', payload)`.
  - Server pushes payload onto a queue for async DB persistence (see Phase 5).
- [ ] Event: `tripStatusChanged` (server → clients) — emitted automatically when REST start/end endpoints fire, so riders get notified without polling.
- [ ] Handle `disconnect` — no special cleanup needed for MVP (rooms clean up automatically), but log it.

**Deliverable:** Using a WebSocket test client (e.g. Postman or a simple script), simulate a driver emitting `locationUpdate` and confirm a "rider" client that joined the same trip room receives the broadcast in real time.

---

## Phase 5 — Async Persistence Queue

- [ ] Add `@nestjs/bull` + a `location` queue backed by Redis.
- [ ] `TrackingGateway` adds a job to the queue on every `locationUpdate` instead of writing to Postgres directly.
- [ ] Implement a `LocationProcessor` (Bull consumer) that batches/writes `LocationPing` rows to Postgres.
- [ ] Add basic error handling/retry (Bull's built-in retry with backoff is enough for MVP).

**Deliverable:** Location pings sent over the socket end up as rows in the `location_ping` table, without blocking or slowing the live broadcast path.

---

## Phase 6 — Horizontal Scaling Readiness

- [ ] Add `@socket.io/redis-adapter` and wire the Socket.io server to use Redis pub/sub for cross-instance broadcasting.
- [ ] Verify (even if only run locally with 2 processes on different ports) that a `locationUpdate` sent to instance A reaches a rider socket connected to instance B.

**Deliverable:** Confirmed multi-instance broadcast works before this ever needs to run in production.

---

## Phase 7 — Flutter: Shared Setup

- [ ] Add dependencies: `socket_io_client`, `geolocator`, `google_maps_flutter` (or `mapbox_maps_flutter`), `http` or `dio`, `flutter_secure_storage` (store JWT).
- [ ] Implement `AuthService` — login/register calls to REST API, store JWT securely.
- [ ] Implement `SocketService` — wraps `socket_io_client`, connects with `auth: { token }`, exposes `joinTrip()`, `emitLocation()`, and stream/callback hooks for incoming events.
- [ ] Implement `TripService` — REST calls for create/assign/start/end/get trip.

**Deliverable:** Shared service layer that both driver and rider UI can consume, with a working authenticated socket connection to the backend.

---

## Phase 8 — Flutter: Driver App

- [ ] Screen: active trip view with "Start Trip" / "End Trip" buttons wired to REST endpoints.
- [ ] On "Start Trip": begin a `Geolocator.getPositionStream()` subscription (use `distanceFilter: 10`, `LocationSettings`).
- [ ] On each position update: call `SocketService.emitLocation(tripId, lat, lng, heading, speed, ts)`.
- [ ] On "End Trip": cancel the position stream subscription and call the end-trip REST endpoint.
- [ ] Add foreground service / background location permissions (Android: `ACCESS_BACKGROUND_LOCATION` + foreground service; iOS: background location mode in `Info.plist`) so tracking survives the app being backgrounded.
- [ ] (Optional resiliency) Buffer unsent location pings locally (e.g. in memory or `sqflite`) and flush them when the socket reconnects.

**Deliverable:** Driver app streams live GPS location to the backend while a trip is active, including through brief backgrounding.

---

## Phase 9 — Flutter: Rider App

- [ ] Screen: trip tracking view with a map (`google_maps_flutter`).
- [ ] On screen load: call `SocketService.joinTrip(tripId)`.
- [ ] Listen for `locationUpdate` events → update a `Marker` for the driver.
- [ ] Animate marker movement between old and new position (simple tween/lerp over ~1s) instead of snapping, for a smooth UX.
- [ ] Listen for `tripStatusChanged` → update UI (e.g. show "Trip completed" and stop listening).
- [ ] Handle initial state: on load, call `GET /trips/:id` to get the last known location before the first socket event arrives.

**Deliverable:** Rider app shows the driver's marker moving on the map in near real time during an active trip.

---

## Phase 10 — End-to-End Test Pass

- [ ] Manual test: register a driver + rider, create a trip, assign the driver, start the trip, physically move (or mock GPS) on the driver device, confirm the rider app marker updates live.
- [ ] Confirm `location_ping` rows are being persisted in Postgres during the trip.
- [ ] Kill and restart the driver app mid-trip — confirm socket reconnects and streaming resumes.
- [ ] End the trip — confirm rider gets notified and socket room stops receiving further updates.

**Deliverable:** Fully working live tracking flow, driver → server → rider, with durable history in Postgres.

---

## Phase 11 — Hardening (post-MVP, do only after Phase 10 passes)

- [ ] Rate-limit `locationUpdate` events per socket (avoid a misbehaving client flooding the server).
- [ ] Add validation (`class-validator`) on every WebSocket payload, not just REST DTOs.
- [ ] Add structured logging + basic metrics (connections count, events/sec).
- [ ] Add integration tests for the gateway (e.g. using `socket.io-client` in a Jest test against a running Nest test app).
- [ ] Add ETA calculation and/or geofencing for arrival detection, if required by product scope.

---

## Notes for the implementing agent

- Build phases in order — Phase 4 (WebSocket gateway) depends on Phase 2 (auth) and Phase 3 (trip lifecycle) being real, not stubbed.
- Keep the live broadcast path (`locationUpdate` → Redis cache → room broadcast) synchronous and fast; keep Postgres writes asynchronous via the queue so DB latency never delays the live stream.
- Authorization checks (driver owns trip, rider is participant, trip is active) must be enforced on the socket events themselves, not just on REST routes — sockets bypass REST guards entirely.
- Treat Redis's cached "last location" as ephemeral/best-effort; Postgres is the source of truth for trip history.
