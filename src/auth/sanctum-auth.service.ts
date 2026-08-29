import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { RedisService } from '../common/redis.service';
import { ValidatedUser } from './types';

@Injectable()
export class SanctumAuthService {
  private readonly logger = new Logger(SanctumAuthService.name);
  private readonly axios: AxiosInstance;
  private readonly cacheTtl: number;

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {
    const base = this.config.get<string>(
      'LARAVEL_API_URL',
      'http://localhost:8000/api',
    );
    this.axios = axios.create({ baseURL: base, timeout: 5000 });
    this.cacheTtl = Number(this.config.get<number>('SANCTUM_CACHE_TTL', 300));
  }

  private cacheKey(token: string) {
    return `sanctum:token:${token}`;
  }

  async validateToken(token?: string): Promise<ValidatedUser | null> {
    if (!token) return null;

    const key = this.cacheKey(token);
    try {
      const cached = await this.redis.get(key);
      if (cached) {
        this.logger.debug('Sanctum cache hit');
        return JSON.parse(cached) as ValidatedUser;
      }
    } catch (err) {
      this.logger.warn('Redis read failed, continuing to Laravel validation');
    }

    try {
      const res = await this.axios.get('/client/profile', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 200 && res.data) {
        const payload = res.data.data ?? res.data;
        if (!payload?.id) {
          this.logger.warn('Laravel profile response missing user id');
          return null;
        }
        const user: ValidatedUser = {
          id: payload.id,
          role: payload.role ?? payload.type ?? 'user',
          ...payload,
        };
        try {
          await this.redis.set(key, JSON.stringify(user), this.cacheTtl);
        } catch (err) {
          this.logger.warn('Failed to write token cache', err as Error);
        }
        return user;
      }
      return null;
    } catch (err: any) {
      if (err?.response?.status === 401) {
        return null;
      }
      this.logger.error(
        'Error validating token with Laravel',
        err?.message ?? err,
      );
      return null;
    }
  }
}
