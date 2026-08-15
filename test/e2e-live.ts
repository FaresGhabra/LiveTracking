/**
 * End-to-end live tracking test.
 *
 * Requires running services on the ports/hardcoded values below.
 * Update tripId/driverToken/riderToken for your test data.
 */
import axios, { AxiosInstance } from 'axios';
import { io, Socket } from 'socket.io-client';
import Redis from 'ioredis';
import { Pool } from 'pg';
import { exec } from 'child_process';
import { promisify } from 'util';

const execAsync = promisify(exec);

interface E2EConfig {
  wsUrl: string;
  laravelUrl: string;
  tripId: number;
  driverToken: string;
  riderToken: string;
  redis: { host: string; port: number; db: number };
  pg: {
    connectionString?: string;
    host?: string;
    port?: number;
    database?: string;
    user?: string;
    password?: string;
  };
  drainCommand: string;
}

function loadConfig(): E2EConfig {
  return {
    wsUrl: 'http://localhost:3001',
    laravelUrl: 'http://localhost:8000',
    tripId: 40,
    driverToken: '5|tDWhIgEHwW006CorjYwYSUjdMVgW2AyL8sQ0VKl87628b32d',
    riderToken: '4|J43v6lZ1eqbngFIsDO49HW154G5OJ7hosvI71YFc73d525b9',
    redis: {
      host: 'localhost',
      port: 6379,
      db: 0,
    },
    pg: {
      host: 'localhost',
      port: 5432,
      database: 'moval',
      user: 'moval',
      password: 'secret',
    },
    drainCommand: 'docker exec movall-app php artisan tracking:drain-pings',
  };
}

function waitForEvent<T>(
  socket: Socket,
  event: string,
  timeoutMs = 5000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(new Error(`Timed out waiting for "${event}"`));
    }, timeoutMs);
    function handler(data: T): void {
      clearTimeout(timer);
      socket.off(event, handler);
      resolve(data);
    }
    socket.once(event, handler);
  });
}

function waitForCount<T>(
  socket: Socket,
  event: string,
  count: number,
  timeoutMs = 10000,
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const items: T[] = [];
    const timer = setTimeout(() => {
      socket.off(event, handler);
      reject(
        new Error(`Expected ${count} "${event}" events, got ${items.length}`),
      );
    }, timeoutMs);
    function handler(data: T): void {
      items.push(data);
      if (items.length >= count) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(items);
      }
    }
    socket.on(event, handler);
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
  const config = loadConfig();
  const http: AxiosInstance = axios.create({ validateStatus: () => true });
  const redis = new Redis(config.redis);
  const pg = new Pool(config.pg);

  let driver: Socket | undefined;
  let rider: Socket | undefined;

  try {
    const pingsKey = `trip:${config.tripId}:pings`;
    const metaKey = `trip:${config.tripId}:meta`;

    // Pre-flight: count existing trackings so we can detect only newly inserted rows.
    const beforeResult = await pg.query<{ count: string }>(
      'SELECT COUNT(*) FROM trip_trackings WHERE trip_id = $1',
      [config.tripId],
    );
    const beforeCount = Number(beforeResult.rows[0]?.count ?? 0);

    console.log(`Starting trip ${config.tripId}...`);
    const startRes = await http.post(
      `${config.laravelUrl}/api/trips/${config.tripId}/start`,
      {},
      { headers: { Authorization: `Bearer ${config.driverToken}` } },
    );
    if (startRes.status >= 400) {
      throw new Error(
        `Failed to start trip: ${startRes.status} ${JSON.stringify(startRes.data)}`,
      );
    }

    driver = io(config.wsUrl, {
      auth: { token: config.driverToken },
      transports: ['websocket'],
    });
    rider = io(config.wsUrl, {
      auth: { token: config.riderToken },
      transports: ['websocket'],
    });

    await Promise.all([
      waitForEvent(driver, 'connect'),
      waitForEvent(rider, 'connect'),
    ]);
    console.log('Driver and rider sockets connected');

    // Clean out any stale pings and meta from a previous run to make Redis assertions deterministic.
    await redis.del(pingsKey, metaKey);

    rider.emit('joinTrip', { tripId: config.tripId });
    await sleep(500);

    const pingsToSend = 5;
    const baseLat = 33.5131;
    const baseLng = 36.292;
    const sentPings: Array<{
      tripId: number;
      lat: number;
      lng: number;
      ts: number;
    }> = [];

    console.log(`Driver sending ${pingsToSend} location pings...`);
    const riderUpdatesPromise = waitForCount<unknown>(
      rider,
      'locationUpdate',
      pingsToSend,
      15000,
    );

    const pingIntervalMs = 2100;
    for (let i = 0; i < pingsToSend; i++) {
      const ping = {
        tripId: config.tripId,
        lat: baseLat + i * 0.001,
        lng: baseLng + i * 0.001,
        ts: Math.floor(Date.now() / 1000),
      };
      sentPings.push(ping);
      driver.emit('locationUpdate', ping);
      if (i < pingsToSend - 1) {
        await sleep(pingIntervalMs);
      }
    }

    const riderUpdates = await riderUpdatesPromise;
    console.log(
      `Rider received ${riderUpdates.length} live locationUpdate events`,
    );

    // Give NestJS a moment to finish Redis I/O.
    await sleep(500);

    const redisLen = await redis.llen(pingsKey);
    const redisTtl = await redis.ttl(pingsKey);
    console.log(`Redis ${pingsKey} length=${redisLen} ttl=${redisTtl}`);

    if (redisLen !== pingsToSend) {
      throw new Error(
        `Expected ${pingsToSend} pings in Redis, found ${redisLen}`,
      );
    }
    if (redisTtl <= 0) {
      throw new Error(`Expected positive TTL on ${pingsKey}, got ${redisTtl}`);
    }

    console.log('Ending trip...');
    const endRes = await http.post(
      `${config.laravelUrl}/api/trips/${config.tripId}/end`,
      {},
      { headers: { Authorization: `Bearer ${config.driverToken}` } },
    );
    if (endRes.status >= 400) {
      throw new Error(
        `Failed to end trip: ${endRes.status} ${JSON.stringify(endRes.data)}`,
      );
    }

    // Wait for the trip-events message to propagate and for the meta cache to be cleared.
    await sleep(1000);
    const metaExists = await redis.exists(metaKey);
    console.log(`Trip meta cache exists after end: ${metaExists === 1}`);
    // The subscriber deletes the meta key on completed/cancelled.
    if (metaExists === 1) {
      throw new Error(
        'Expected trip meta cache to be invalidated after trip end',
      );
    }

    console.log('Draining Redis pings into Postgres...');
    const { stdout, stderr } = await execAsync(config.drainCommand);
    console.log(stdout.trim());
    if (stderr) console.error(stderr);

    const afterResult = await pg.query<{ count: string }>(
      'SELECT COUNT(*) FROM trip_trackings WHERE trip_id = $1',
      [config.tripId],
    );
    const afterCount = Number(afterResult.rows[0]?.count ?? 0);
    const inserted = afterCount - beforeCount;
    console.log(
      `trip_trackings before=${beforeCount} after=${afterCount} inserted=${inserted}`,
    );

    if (inserted !== pingsToSend) {
      throw new Error(
        `Expected ${pingsToSend} inserted rows, found ${inserted}`,
      );
    }

    const sample = await pg.query(
      `SELECT trip_id,
              ST_AsGeoJSON(location_point) AS point,
              recorded_at
       FROM trip_trackings
       WHERE trip_id = $1
       ORDER BY recorded_at
       LIMIT 1`,
      [config.tripId],
    );
    console.log('Sample stored row:', sample.rows[0]);

    // Cleanup Redis key; leave Postgres rows in place as evidence.
    await redis.del(pingsKey);

    console.log('\nE2E live tracking flow passed.');
  } finally {
    driver?.disconnect();
    rider?.disconnect();
    await redis.quit();
    await pg.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
