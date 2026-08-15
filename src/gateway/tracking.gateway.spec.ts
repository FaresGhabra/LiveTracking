import { TrackingGateway } from './tracking.gateway';

describe('TrackingGateway', () => {
  let auth: any;
  let trips: any;
  let redis: any;
  let gateway: TrackingGateway;

  beforeEach(() => {
    auth = { validateToken: jest.fn() };
    trips = { getTripParticipants: jest.fn() };
    redis = {
      get: jest.fn(),
      set: jest.fn(),
      del: jest.fn(),
      rpush: jest.fn(),
      expire: jest.fn(),
    };
    gateway = new TrackingGateway(auth, trips, redis);
  });

  const makeClient = (user: any, token = 'tok') => ({
    handshake: { auth: { token } },
    id: 'sock1',
    data: { user, lastLocationAt: 0 },
    disconnect: jest.fn(),
    join: jest.fn(),
    emit: jest.fn(),
  });

  describe('handleConnection', () => {
    it('disconnects when token invalid', async () => {
      auth.validateToken.mockResolvedValue(null);
      const client = makeClient(null);

      await gateway.handleConnection(client as any);

      expect(auth.validateToken).toHaveBeenCalledWith('tok');
      expect(client.disconnect).toHaveBeenCalledWith(true);
    });

    it('attaches user on valid token', async () => {
      const user = { id: 42, role: 'driver' };
      auth.validateToken.mockResolvedValue(user);
      const client = makeClient(null);

      await gateway.handleConnection(client as any);

      expect(client.data.user).toEqual(user);
      expect(client.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('joinTrip', () => {
    it('joins the room and replays last location for a participant', async () => {
      const client = makeClient({ id: 7 });
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'accepted',
      });
      redis.get.mockResolvedValue(JSON.stringify({ lat: 1, lng: 2, ts: 10 }));

      await gateway.joinTrip(client as any, { tripId: '1' });

      expect(client.join).toHaveBeenCalledWith('trip:1');
      expect(redis.get).toHaveBeenCalledWith('trip:1:last');
      expect(client.emit).toHaveBeenCalledWith('locationUpdate', {
        lat: 1,
        lng: 2,
        ts: 10,
      });
    });

    it('rejects a non-participant', async () => {
      const client = makeClient({ id: 99 });
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'accepted',
      });

      await gateway.joinTrip(client as any, { tripId: '1' });

      expect(client.join).not.toHaveBeenCalled();
    });

    it('rejects when trip not found', async () => {
      const client = makeClient({ id: 7 });
      trips.getTripParticipants.mockResolvedValue(null);

      await gateway.joinTrip(client as any, { tripId: '1' });

      expect(client.join).not.toHaveBeenCalled();
    });
  });

  describe('locationUpdate', () => {
    const payload = (over: any = {}) => ({
      tripId: '1',
      lat: 10,
      lng: 20,
      ts: 100,
      ...over,
    });

    it('accepts, broadcasts and queues history when the driver updates an active trip', async () => {
      const client = makeClient({ id: 9 });
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'in_progress',
      });
      redis.rpush.mockResolvedValue(1);
      redis.expire.mockResolvedValue(true);
      const toEmit = jest.fn();
      (gateway as any).server = { to: jest.fn(() => ({ emit: toEmit })) };

      await gateway.locationUpdate(client as any, payload());

      expect(redis.set).toHaveBeenCalledWith(
        'trip:1:last',
        expect.any(String),
        60,
      );
      expect(toEmit).toHaveBeenCalled();
      expect(redis.rpush).toHaveBeenCalledWith(
        'trip:1:pings',
        expect.any(String),
      );
      expect(redis.expire).toHaveBeenCalledWith('trip:1:pings', 86400);
    });

    it('rejects a non-driver', async () => {
      const client = makeClient({ id: 7 }); // passenger
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'in_progress',
      });

      await gateway.locationUpdate(client as any, payload());

      expect(redis.rpush).not.toHaveBeenCalled();
    });

    it('rejects when trip status is not active', async () => {
      const client = makeClient({ id: 9 });
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'completed',
      });

      await gateway.locationUpdate(client as any, payload());

      expect(redis.rpush).not.toHaveBeenCalled();
    });

    it('rate-limits updates faster than the configured window', async () => {
      const client = makeClient({ id: 9 });
      client.data.lastLocationAt = Date.now();
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'in_progress',
      });

      await gateway.locationUpdate(client as any, payload());

      expect(trips.getTripParticipants).not.toHaveBeenCalled();
    });
  });
});
