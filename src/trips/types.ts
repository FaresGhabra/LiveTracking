export interface TripMeta {
  tripId: number;
  /** Client id of the passenger (matches the authenticated Sanctum user id). */
  passengerId: number | null;
  /** driver_profiles.id of the assigned driver. */
  assignedDriverId: number | null;
  /** Client id of the assigned driver (matches the authenticated Sanctum user id). */
  driverClientId: number | null;
  /** Current trip status (pending | searching | accepted | in_progress | completed | cancelled). */
  status: string;
}

/** Trip statuses during which live location updates should be accepted and broadcast. */
export const ACTIVE_TRIP_STATUSES = ['accepted', 'in_progress'];
