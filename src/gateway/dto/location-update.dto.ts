import { IsNumber, Min, Max, IsOptional } from 'class-validator';

export class LocationUpdateDto {
  @IsNumber()
  tripId: number;

  @IsNumber()
  @Min(-90)
  @Max(90)
  lat: number;

  @IsNumber()
  @Min(-180)
  @Max(180)
  lng: number;

  @IsOptional()
  @IsNumber()
  heading?: number;

  @IsOptional()
  @IsNumber()
  speed?: number;

  /**
   * Unix timestamp in seconds (UTC). The Laravel side stores this as a
   * timestamp, so sending milliseconds will produce incorrect recorded times.
   */
  @IsNumber()
  ts: number;
}

export class JoinTripDto {
  @IsNumber()
  tripId: number;
}
