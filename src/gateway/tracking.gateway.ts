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
import { Server, Socket } from 'socket.io';
import { OnModuleDestroy } from '@nestjs/common';
import { createAdapter } from '@socket.io/redis-adapter';
import Redis from 'ioredis';
import { SanctumAuthService } from '../auth/sanctum-auth.service';
import { RedisService } from '../common/redis.service';
import { TripsReadService } from '../trips/trips-read.service';
import { ACTIVE_TRIP_STATUSES } from '../trips/types';
import { LocationUpdateDto, JoinTripDto } from './dto/location-update.dto';

const LAST_LOCATION_TTL = 60;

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
    private auth: SanctumAuthService,
    private trips: TripsReadService,
    private redis: RedisService,
  ) {
    this.rateLimitMs = Number(process.env.LOCATION_RATE_LIMIT_MS ?? 2000);
  }

  private pubClient?: Redis;
  private subClient?: Redis;

  afterInit(server: Server) {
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

  async handleConnection(client: Socket) {
    const token = client.handshake.auth?.token as string | undefined;
    this.logger.verbose(`New socket connection attempt: ${client.id}`);

    const user = await this.auth.validateToken(token);
    if (!user) {
      this.logger.warn(
        `Socket ${client.id} disconnected: invalid or missing token`,
      );
      client.disconnect(true);
      return;
    }

    client.data.user = user;
    client.data.lastLocationAt = 0;
    this.logger.verbose(`Socket ${client.id} authenticated as ${user.id}`);
  }

  @SubscribeMessage('joinTrip')
  async joinTrip(
    @ConnectedSocket() client: Socket,
    @MessageBody() body: JoinTripDto,
  ) {
    const userId = client.data.user?.id;
    if (!userId) return;

    const trip = await this.trips.getTripParticipants(body.tripId);
    if (!trip) {
      this.logger.warn(
        `joinTrip rejected: trip ${body.tripId} not found (socket ${client.id})`,
      );
      return;
    }

    const isPassenger = trip.passengerId === userId;
    const isDriver = trip.driverClientId === userId;
    if (!isPassenger && !isDriver) {
      this.logger.warn(
        `joinTrip rejected: user ${userId} is not a participant of trip ${body.tripId} (socket ${client.id})`,
      );
      return;
    }

    client.join(`trip:${body.tripId}`);
    this.logger.verbose(`Socket ${client.id} joined trip:${body.tripId}`);

    const last = await this.redis.get(`trip:${body.tripId}:last`);
    if (last) client.emit('locationUpdate', JSON.parse(last));
  }

  @SubscribeMessage('locationUpdate')
  async locationUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() data: LocationUpdateDto,
  ) {
    const userId = client.data.user?.id;
    if (!userId) return;

    const now = Date.now();
    if (now - (client.data.lastLocationAt ?? 0) < this.rateLimitMs) {
      this.logger.warn(`locationUpdate rate-limited on socket ${client.id}`);
      return;
    }
    client.data.lastLocationAt = now;

    const trip = await this.trips.getTripParticipants(data.tripId);
    if (!trip) {
      this.logger.warn(
        `locationUpdate rejected: trip ${data.tripId} not found (socket ${client.id})`,
      );
      return;
    }

    if (trip.driverClientId !== userId) {
      this.logger.warn(
        `locationUpdate rejected: user ${userId} is not the driver of trip ${data.tripId} (socket ${client.id})`,
      );
      return;
    }

    if (!ACTIVE_TRIP_STATUSES.includes(trip.status)) {
      this.logger.warn(
        `locationUpdate rejected: trip ${data.tripId} status is ${trip.status}, not active (socket ${client.id})`,
      );
      return;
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
      return;
    }

    const expired = await this.redis.expire(pingsKey, 86400);
    if (!expired) {
      this.logger.error(`Failed to set TTL on ${pingsKey}`);
    }

    this.server.to(roomKey).emit('locationUpdate', data);
  }
}
