import { SanctumAuthService } from './sanctum-auth.service';
import { RedisService } from '../common/redis.service';
import { ConfigService } from '@nestjs/config';

jest.mock('axios', () => ({
  create: jest.fn(),
}));

describe('SanctumAuthService', () => {
  let service: SanctumAuthService;
  let redis: Partial<RedisService>;
  let config: Partial<ConfigService>;
  const axiosCreate = require('axios').create;

  beforeEach(() => {
    redis = {
      get: jest.fn(),
      set: jest.fn(),
    };

    config = {
      get: (key: string, def?: any) => {
        if (key === 'LARAVEL_API_URL') return 'http://localhost/api';
        if (key === 'SANCTUM_CACHE_TTL') return 300;
        return def;
      },
    };
  });

  it('returns cached user when Redis has token', async () => {
    (redis.get as jest.Mock).mockResolvedValue(
      JSON.stringify({ id: 5, role: 'driver' }),
    );
    service = new SanctumAuthService(config as any, redis as any);

    const user = await service.validateToken('token123');

    expect(user).toEqual({ id: 5, role: 'driver' });
    expect(redis.get).toHaveBeenCalled();
  });

  it('calls Laravel when cache misses and stores the result', async () => {
    (redis.get as jest.Mock).mockResolvedValue(null);

    const mockGet = jest
      .fn()
      .mockResolvedValue({ status: 200, data: { id: 7, role: 'rider' } });
    axiosCreate.mockReturnValue({ get: mockGet });

    (redis.set as jest.Mock).mockResolvedValue(true);
    service = new SanctumAuthService(config as any, redis as any);

    const user = await service.validateToken('token-abc');

    expect(mockGet).toHaveBeenCalledWith('/client/profile', expect.any(Object));
    expect(redis.set).toHaveBeenCalled();
    expect(user).toMatchObject({ id: 7, role: 'rider' });
  });

  it('returns null for 401 response', async () => {
    (redis.get as jest.Mock).mockResolvedValue(null);
    const mockGet = jest.fn().mockRejectedValue({ response: { status: 401 } });
    axiosCreate.mockReturnValue({ get: mockGet });

    service = new SanctumAuthService(config as any, redis as any);

    const user = await service.validateToken('bad-token');

    expect(user).toBeNull();
  });
});
