import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { RedisService } from '../common/redis.service';
import { TrackingGateway } from './tracking.gateway';

const DEFAULT_CHANNEL = 'sanctum-token-revocations';

@Injectable()
export class TokenRevocationSubscriber implements OnModuleInit {
  private readonly logger = new Logger(TokenRevocationSubscriber.name);
  private readonly channel: string;

  constructor(
    private readonly redis: RedisService,
    private readonly gateway: TrackingGateway,
  ) {
    this.channel = process.env.TOKEN_REVOCATION_CHANNEL ?? DEFAULT_CHANNEL;
  }

  onModuleInit() {
    this.redis.subscribe(this.channel, (_channel, message) => {
      if (_channel !== this.channel) return;

      let payload: any;
      try {
        payload = JSON.parse(message);
      } catch (err) {
        payload = message;
      }

      // If message is a plain token string
      if (typeof payload === 'string') {
        const token = payload;
        this.logger.verbose(`Token revocation received for token (string)`);
        void this.redis.del(`sanctum:token:${token}`);
        return;
      }

      if (payload?.token) {
        this.logger.verbose(`Token revocation received for token`);
        void this.redis.del(`sanctum:token:${payload.token}`);
      }

      if (payload?.userId) {
        this.logger.verbose(
          `Token revocation received for user ${payload.userId}`,
        );
        // Disconnect any sockets authenticated as this user
        try {
          const sockets = (this.gateway.server.sockets as any).sockets;
          for (const [, socket] of sockets) {
            if (socket?.data?.user?.id === payload.userId) {
              socket.disconnect(true);
            }
          }
        } catch (err) {
          this.logger.warn(
            'Failed to disconnect sockets for revoked user',
            err as Error,
          );
        }
      }
    });
  }
}
