import { Module } from '@nestjs/common';
import { SanctumAuthService } from './sanctum-auth.service';
import { RedisService } from '../common/redis.service';
import { ConfigModule } from '@nestjs/config';

@Module({
  imports: [ConfigModule],
  providers: [SanctumAuthService, RedisService],
  exports: [SanctumAuthService, RedisService],
})
export class AuthModule {}
