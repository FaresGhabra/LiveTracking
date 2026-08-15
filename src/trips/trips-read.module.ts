import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthModule } from '../auth/auth.module';
import { PgService } from '../common/pg.service';
import { TripsReadService } from './trips-read.service';

@Module({
  imports: [ConfigModule, AuthModule],
  providers: [PgService, TripsReadService],
  exports: [TripsReadService],
})
export class TripsReadModule {}
