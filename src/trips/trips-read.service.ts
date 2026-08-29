import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PgService } from '../common/pg.service';
import { RedisService } from '../common/redis.service';
import { TripMeta } from './types';

@Injectable()
export class TripsReadService {
  private readonly logger = new Logger(TripsReadService.name);
  private readonly metaTtl: number;

  constructor(
    private readonly pg: PgService,
    private readonly redis: RedisService,
    config: ConfigService,
  ) {
    this.metaTtl = Number(config.get<number>('TRIP_META_CACHE_TTL', 20));
  }

  private cacheKey(tripId: string | number) {
    return `trip:${tripId}:meta`;
  }

  async getTripParticipants(tripId: string | number): Promise<TripMeta | null> {
    const id = Number(tripId);
    if (!Number.isFinite(id)) return null;

    const key = this.cacheKey(id);
    try {
      const cached = await this.redis.get(key);
      if (cached) return JSON.parse(cached) as TripMeta;
    } catch (err) {
      this.logger.warn('Trip meta cache read failed', err as Error);
    }

    try {
      const res = await this.pg.query<{
        id: number;
        passenger_id: number | null;
        assigned_driver_id: number | null;
        status: string;
        driver_client_id: number | null;
      }>(
        `SELECT t.id,
                t.passenger_id,
                t.assigned_driver_id,
                t.status,
                dp.client_id AS driver_client_id
         FROM trips t
         LEFT JOIN driver_profiles dp ON dp.id = t.assigned_driver_id
         WHERE t.id = $1
         LIMIT 1`,
        [id],
      );

      const row = res.rows[0];
      if (!row) {
        this.logger.warn(`Trip ${id} not found in tracking DB`);
        return null;
      }

      const meta: TripMeta = {
        tripId: Number(row.id),
        passengerId: row.passenger_id ? Number(row.passenger_id) : null,
        assignedDriverId: row.assigned_driver_id
          ? Number(row.assigned_driver_id)
          : null,
        driverClientId: row.driver_client_id
          ? Number(row.driver_client_id)
          : null,
        status: row.status,
      };

      try {
        await this.redis.set(key, JSON.stringify(meta), this.metaTtl);
      } catch (err) {
        this.logger.warn('Failed to cache trip meta', err as Error);
      }

      return meta;
    } catch (err) {
      this.logger.error(
        'Failed to read trip participants from Postgres',
        err as Error,
      );
      return null;
    }
  }
}
