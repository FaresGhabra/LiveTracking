import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { TripsReadModule } from '../trips/trips-read.module';
import { TrackingGateway } from './tracking.gateway';
import { TripEventsSubscriber } from './trip-events.subscriber';
import { TokenRevocationSubscriber } from './token-revocation.subscriber';

@Module({
  imports: [AuthModule, TripsReadModule],
  providers: [TrackingGateway, TripEventsSubscriber, TokenRevocationSubscriber],
})
export class TrackingModule {}
