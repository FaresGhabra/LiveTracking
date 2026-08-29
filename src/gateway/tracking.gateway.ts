import {
  ConnectedSocket,
  MessageBody,
  OnGatewayConnection,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Logger } from '@nestjs/common';
import { UsePipes, ValidationPipe } from '@nestjs/common';
import { Server, Socket, DefaultEventsMap } from 'socket.io';
import { OnModuleDestroy } from '@nestjs/common';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { SanctumAuthService } from '../auth/sanctum-auth.service';
import { RedisService } from '../common/redis.service';
import { TripsReadService } from '../trips/trips-read.service';
import { ACTIVE_TRIP_STATUSES } from '../trips/types';
import { ValidatedUser } from '../auth/types';
import { LocationUpdateDto, JoinTripDto } from './dto/location-update.dto';

const LAST_LOCATION_TTL = 60;

interface SocketData {
  user?: ValidatedUser;
  lastLocationAt?: number;
}

type TrackingSocket = Socket<
  DefaultEventsMap,
  DefaultEventsMap,
  DefaultEventsMap,
  SocketData
>;

type AckResponse =
  | { success: true; tripId: number }
  | { success: false; reason: string; tripId?: number; status?: string };

@WebSocketGateway({ cors: true })
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  }),
)
export class TrackingGateway
  implements OnGatewayConnection, OnGatewayInit, OnModuleDestroy
{
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(TrackingGateway.name);
  private readonly rateLimitMs: number;

  constructor(
    private readonly auth: SanctumAuthService,
    private readonly trips: TripsReadService,
    private readonly redis: RedisService,
  ) {
    this.rateLimitMs = Number(process.env.LOCATION_RATE_LIMIT_MS ?? 2000);
  }

  private pubClient?: Redis;
  private subClient?: Redis;

  afterInit(server: Server) {
    // Authenticate every Socket.IO connection before it is considered "connected".
    // This prevents race conditions where a client emits events before handleConnection finishes.
    server.use((socket, next) => {
      const trackingSocket = socket as TrackingSocket;
      void this.auth
        .validateToken(
          trackingSocket.handshake.auth?.token as string | undefined,
        )
        .then((user) => {
          if (!user) {
            this.logger.warn(
              `Socket ${trackingSocket.id} rejected: invalid or missing token`,
            );
            return next(new Error('Unauthorized'));
          }
          trackingSocket.data.user = user;
          trackingSocket.data.lastLocationAt = 0;
          this.logger.verbose(
            `Socket ${trackingSocket.id} authenticated as ${user.id}`,
          );
          next();
        })
        .catch((err) => {
          this.logger.error(
            `Socket ${trackingSocket.id} auth middleware error`,
            err as Error,
          );
          next(new Error('Auth failed'));
        });
    });

    if (process.env.SOCKET_IO_REDIS_ADAPTER === 'true') {
      try {
        const host = process.env.REDIS_HOST ?? '127.0.0.1';
        const port = Number(process.env.REDIS_PORT ?? 6379);
        this.pubClient = new Redis({ host, port });
        this.subClient = new Redis({ host, port });
        // attach adapter to the underlying server
        (server as any).adapter(createAdapter(this.pubClient, this.subClient));
        this.logger.log('Socket.IO Redis adapter enabled');
      } catch (err) {
        this.logger.error(
          'Failed to initialize Socket.IO Redis adapter',
          err as Error,
        );
      }
    }
  }

  onModuleDestroy() {
    try {
      this.pubClient?.disconnect();
      this.subClient?.disconnect();
    } catch (err) {
      this.logger.warn(
        'Error disconnecting redis adapter clients',
        err as Error,
      );
    }
  }

  handleConnection(client: TrackingSocket) {
    this.logger.verbose(
      `Socket ${client.id} connected as ${client.data.user?.id}`,
    );
  }

  @SubscribeMessage('joinTrip')
  async joinTrip(
    @ConnectedSocket() client: TrackingSocket,
    @MessageBody() body: JoinTripDto,
  ): Promise<AckResponse> {
    const userId = client.data.user?.id;
    if (!userId) {
      return { success: false, reason: 'unauthenticated' };
    }

    const trip = await this.trips.getTripParticipants(body.tripId);
    if (!trip) {
      this.logger.warn(
        `joinTrip rejected: trip ${body.tripId} not found (socket ${client.id})`,
      );
      return { success: false, reason: 'trip_not_found', tripId: body.tripId };
    }

    const isPassenger = trip.passengerId === userId;
    const isDriver = trip.driverClientId === userId;
    if (!isPassenger && !isDriver) {
      this.logger.warn(
        `joinTrip rejected: user ${userId} is not a participant of trip ${body.tripId} (socket ${client.id})`,
      );
      return { success: false, reason: 'not_participant', tripId: body.tripId };
    }

    await client.join(`trip:${body.tripId}`);
    this.logger.verbose(`Socket ${client.id} joined trip:${body.tripId}`);

    const last = await this.redis.get(`trip:${body.tripId}:last`);
    if (last) client.emit('locationUpdate', JSON.parse(last));

    return { success: true, tripId: body.tripId };
  }

  @SubscribeMessage('locationUpdate')
  async locationUpdate(
    @ConnectedSocket() client: TrackingSocket,
    @MessageBody() data: LocationUpdateDto,
  ): Promise<AckResponse> {
    const userId = client.data.user?.id;
    if (!userId) {
      return { success: false, reason: 'unauthenticated' };
    }

    const now = Date.now();
    if (now - (client.data.lastLocationAt ?? 0) < this.rateLimitMs) {
      this.logger.warn(`locationUpdate rate-limited on socket ${client.id}`);
      return { success: false, reason: 'rate_limited', tripId: data.tripId };
    }
    client.data.lastLocationAt = now;

    const trip = await this.trips.getTripParticipants(data.tripId);
    if (!trip) {
      this.logger.warn(
        `locationUpdate rejected: trip ${data.tripId} not found (socket ${client.id})`,
      );
      return { success: false, reason: 'trip_not_found', tripId: data.tripId };
    }

    if (trip.driverClientId !== userId) {
      this.logger.warn(
        `locationUpdate rejected: user ${userId} is not the driver of trip ${data.tripId} (socket ${client.id})`,
      );
      return { success: false, reason: 'not_driver', tripId: data.tripId };
    }

    if (!ACTIVE_TRIP_STATUSES.includes(trip.status)) {
      this.logger.warn(
        `locationUpdate rejected: trip ${data.tripId} status is ${trip.status}, not active (socket ${client.id})`,
      );
      return {
        success: false,
        reason: 'trip_not_active',
        tripId: data.tripId,
        status: trip.status,
      };
    }

    const roomKey = `trip:${data.tripId}`;
    const pingsKey = `${roomKey}:pings`;
    const pingPayload = JSON.stringify({ ...data, tripId: data.tripId });

    await this.redis.set(
      roomKey + ':last',
      JSON.stringify(data),
      LAST_LOCATION_TTL,
    );

    const newLength = await this.redis.rpush(pingsKey, pingPayload);
    if (newLength === 0) {
      this.logger.error(
        `Failed to persist ping to Redis for trip ${data.tripId}`,
      );
      client.emit('locationUpdateFailed', {
        tripId: data.tripId,
        reason: 'persist_failed',
      });
      return { success: false, reason: 'persist_failed', tripId: data.tripId };
    }

    const expired = await this.redis.expire(pingsKey, 86400);
    if (!expired) {
      this.logger.error(`Failed to set TTL on ${pingsKey}`);
    }

    this.server.to(roomKey).emit('locationUpdate', data);
    return { success: true, tripId: data.tripId };
  }
}
