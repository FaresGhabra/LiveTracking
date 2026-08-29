import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { RedisService } from '../common/redis.service';
import { TripsReadService } from '../trips/trips-read.service';
import { TrackingGateway } from './tracking.gateway';

const TRIP_EVENTS_CHANNEL = 'trip-events';

@Injectable()
export class TripEventsSubscriber implements OnModuleInit {
  private readonly logger = new Logger(TripEventsSubscriber.name);

  constructor(
    private readonly redis: RedisService,
    private readonly trips: TripsReadService,
    private readonly gateway: TrackingGateway,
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

      // A trip returning to `searching` from `accepted` means its driver handed it back.
      // They keep their socket in the room unless we take it, and locationUpdate
      // broadcasts to the whole room — so once the trip is re-awarded and started, the
      // driver who walked away would watch the passenger's live position for the entire
      // trip. Sending is already blocked for them (assigned_driver_id is null, so
      // locationUpdate's driver check fails); receiving is what has to be closed here.
      if (event.status === 'searching') {
        void this.evictAllButPassenger(event.tripId, room);
      }
    });
  }

  /**
   * Clear the room of everyone except the passenger.
   *
   * Deliberately not socketsLeave(room), which is what the completed/cancelled branch
   * above can afford: the passenger is allowed in the room at any status, and evicting
   * them here would silently stop them receiving the tripStatusChanged for the *next*
   * driver being accepted.
   */
  private async evictAllButPassenger(
    tripId: number,
    room: string,
  ): Promise<void> {
    try {
      // Awaited, unlike the fire-and-forget del above, and before the read below.
      // getTripParticipants reads through this very key, so a delete still in flight
      // would hand back stale meta that still names the released driver — and we would
      // evict the passenger and keep the driver, exactly backwards.
      await this.redis.del(`trip:${tripId}:meta`);
      // The released driver's last coordinates, which joinTrip replays to whoever joins
      // next. Without this the passenger's first frame after the hand-back is the
      // position of a driver who is no longer coming.
      await this.redis.del(`${room}:last`);

      const trip = await this.trips.getTripParticipants(tripId);
      const passengerId = trip?.passengerId ?? null;

      const sockets = await this.gateway.server.in(room).fetchSockets();
      for (const socket of sockets) {
        const data = socket.data as { user?: { id?: number } };
        if (data.user?.id !== passengerId) {
          socket.leave(room);
        }
      }
    } catch (err) {
      this.logger.error(
        `Failed to clear released driver from ${room}`,
        err as Error,
      );
    }
  }
}
