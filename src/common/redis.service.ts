import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import Redis from 'ioredis';
import { ConfigService } from '@nestjs/config';

export type RedisMessageHandler = (channel: string, message: string) => void;

@Injectable()
export class RedisService implements OnModuleDestroy {
  private readonly client: Redis;
  private readonly logger = new Logger(RedisService.name);

  constructor(private readonly config: ConfigService) {
    const host = this.config.get<string>('REDIS_HOST', '127.0.0.1');
    const port = this.config.get<number>('REDIS_PORT', 6379);
    this.client = new Redis({ host, port });

    this.client.on('error', (err) => this.logger.error('Redis error', err));
  }

  async get(key: string): Promise<string | null> {
    try {
      return await this.client.get(key);
    } catch (err) {
      this.logger.error('Redis get failed', err as Error);
      return null;
    }
  }

  async set(key: string, value: string, ttlSeconds?: number): Promise<boolean> {
    try {
      if (ttlSeconds) {
        await this.client.set(key, value, 'EX', ttlSeconds);
      } else {
        await this.client.set(key, value);
      }
      return true;
    } catch (err) {
      this.logger.error('Redis set failed', err as Error);
      return false;
    }
  }

  async del(key: string): Promise<number> {
    try {
      return await this.client.del(key);
    } catch (err) {
      this.logger.error('Redis del failed', err as Error);
      return 0;
    }
  }

  async expire(key: string, ttlSeconds: number): Promise<boolean> {
    try {
      const result = await this.client.expire(key, ttlSeconds);
      return result === 1;
    } catch (err) {
      this.logger.error('Redis expire failed', err as Error);
      return false;
    }
  }

  async rpush(key: string, value: string): Promise<number> {
    try {
      return await this.client.rpush(key, value);
    } catch (err) {
      this.logger.error('Redis rpush failed', err as Error);
      return 0;
    }
  }

  private subscriber: Redis | null = null;

  private getSubscriber(): Redis {
    if (!this.subscriber) {
      const host = this.config.get<string>('REDIS_HOST', '127.0.0.1');
      const port = this.config.get<number>('REDIS_PORT', 6379);
      this.subscriber = new Redis({ host, port });
      this.subscriber.on('error', (err) =>
        this.logger.error('Redis subscriber error', err),
      );
    }
    return this.subscriber;
  }

  subscribe(channel: string, handler: RedisMessageHandler): void {
    const sub = this.getSubscriber();
    sub.subscribe(channel, (err, count) => {
      if (err) {
        this.logger.error(`Failed to subscribe to ${channel}`, err);
        return;
      }
      this.logger.verbose(`Subscribed to ${channel} (${count} channel(s))`);
    });

    sub.on('message', (channelName, message) => {
      handler(channelName, message);
    });
  }

  onModuleDestroy() {
    this.client.disconnect();
    this.subscriber?.disconnect();
  }
}
