import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { RedisService } from '../common/redis.service';
import { TrackingGateway } from './tracking.gateway';

const TRIP_EVENTS_CHANNEL = 'trip-events';

@Injectable()
export class TripEventsSubscriber implements OnModuleInit {
  private readonly logger = new Logger(TripEventsSubscriber.name);

  constructor(
    private redis: RedisService,
    private gateway: TrackingGateway,
  ) {}

  onModuleInit() {
    this.redis.subscribe(TRIP_EVENTS_CHANNEL, (channel, message) => {
      if (channel !== TRIP_EVENTS_CHANNEL) return;

      let event: { tripId: number; status: string };
      try {
        event = JSON.parse(message);
      } catch (err) {
        this.logger.error('Malformed trip-events message', err as Error);
        return;
      }

      if (!event?.tripId || !event?.status) {
        this.logger.warn(`Ignoring incomplete trip-events message: ${message}`);
        return;
      }

      this.logger.verbose(
        `trip-events: trip ${event.tripId} -> ${event.status}`,
      );

      const room = `trip:${event.tripId}`;
      this.gateway.server.to(room).emit('tripStatusChanged', {
        tripId: event.tripId,
        status: event.status,
      });

      this.redis.del(`trip:${event.tripId}:meta`).catch(() => undefined);

      if (event.status === 'completed' || event.status === 'cancelled') {
        this.redis.del(`${room}:last`).catch(() => undefined);
        this.gateway.server.socketsLeave(room);
      }
    });
  }
}
