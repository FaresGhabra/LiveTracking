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

  const makeServer = () => ({
    use: jest.fn(),
    adapter: jest.fn(),
  });

  const flushMicrotasks = () =>
    new Promise((resolve) => process.nextTick(resolve));

  describe('afterInit', () => {
    it('registers auth middleware that rejects invalid tokens', async () => {
      auth.validateToken.mockResolvedValue(null);
      const server = makeServer();
      const socket = makeClient(null);
      const next = jest.fn();

      gateway.afterInit(server as any);
      const middleware = server.use.mock.calls[0][0];
      middleware(socket, next);
      await flushMicrotasks();

      expect(auth.validateToken).toHaveBeenCalledWith('tok');
      expect(next).toHaveBeenCalledWith(expect.any(Error));
      expect(socket.data.user).toBeNull();
    });

    it('registers auth middleware that authenticates valid tokens', async () => {
      const user = { id: 42, role: 'driver' };
      auth.validateToken.mockResolvedValue(user);
      const server = makeServer();
      const socket = makeClient(null);
      const next = jest.fn();

      gateway.afterInit(server as any);
      const middleware = server.use.mock.calls[0][0];
      middleware(socket, next);
      await flushMicrotasks();

      expect(socket.data.user).toEqual(user);
      expect(socket.data.lastLocationAt).toBe(0);
      expect(next).toHaveBeenCalledWith();
    });

    it('handles auth middleware errors gracefully', async () => {
      auth.validateToken.mockRejectedValue(new Error('network'));
      const server = makeServer();
      const socket = makeClient(null);
      const next = jest.fn();

      gateway.afterInit(server as any);
      const middleware = server.use.mock.calls[0][0];
      middleware(socket, next);
      await flushMicrotasks();

      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('handleConnection', () => {
    it('does not disconnect or re-authenticate', () => {
      const client = makeClient({ id: 42 });

      gateway.handleConnection(client as any);

      expect(auth.validateToken).not.toHaveBeenCalled();
      expect(client.disconnect).not.toHaveBeenCalled();
    });
  });

  describe('joinTrip', () => {
    it('joins the room, replays last location, and acks success', async () => {
      const client = makeClient({ id: 7 });
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'accepted',
      });
      redis.get.mockResolvedValue(JSON.stringify({ lat: 1, lng: 2, ts: 10 }));

      const ack = await gateway.joinTrip(client as any, { tripId: 1 });

      expect(client.join).toHaveBeenCalledWith('trip:1');
      expect(redis.get).toHaveBeenCalledWith('trip:1:last');
      expect(client.emit).toHaveBeenCalledWith('locationUpdate', {
        lat: 1,
        lng: 2,
        ts: 10,
      });
      expect(ack).toEqual({ success: true, tripId: 1 });
    });

    it('rejects a non-participant with an error ack', async () => {
      const client = makeClient({ id: 99 });
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'accepted',
      });

      const ack = await gateway.joinTrip(client as any, { tripId: 1 });

      expect(client.join).not.toHaveBeenCalled();
      expect(ack).toEqual({
        success: false,
        reason: 'not_participant',
        tripId: 1,
      });
    });

    it('rejects when trip not found with an error ack', async () => {
      const client = makeClient({ id: 7 });
      trips.getTripParticipants.mockResolvedValue(null);

      const ack = await gateway.joinTrip(client as any, { tripId: 1 });

      expect(client.join).not.toHaveBeenCalled();
      expect(ack).toEqual({
        success: false,
        reason: 'trip_not_found',
        tripId: 1,
      });
    });
  });

  describe('locationUpdate', () => {
    const payload = (over: any = {}) => ({
      tripId: 1,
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

      const ack = await gateway.locationUpdate(client as any, payload());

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
      expect(ack).toEqual({ success: true, tripId: 1 });
    });

    it('rejects a non-driver with an error ack', async () => {
      const client = makeClient({ id: 7 }); // passenger
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'in_progress',
      });

      const ack = await gateway.locationUpdate(client as any, payload());

      expect(redis.rpush).not.toHaveBeenCalled();
      expect(ack).toEqual({
        success: false,
        reason: 'not_driver',
        tripId: 1,
      });
    });

    it('rejects when trip status is not active with an error ack', async () => {
      const client = makeClient({ id: 9 });
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'completed',
      });

      const ack = await gateway.locationUpdate(client as any, payload());

      expect(redis.rpush).not.toHaveBeenCalled();
      expect(ack).toEqual({
        success: false,
        reason: 'trip_not_active',
        tripId: 1,
        status: 'completed',
      });
    });

    it('rate-limits updates faster than the configured window and acks', async () => {
      const client = makeClient({ id: 9 });
      client.data.lastLocationAt = Date.now();
      trips.getTripParticipants.mockResolvedValue({
        tripId: 1,
        passengerId: 7,
        assignedDriverId: 3,
        driverClientId: 9,
        status: 'in_progress',
      });

      const ack = await gateway.locationUpdate(client as any, payload());

      expect(trips.getTripParticipants).not.toHaveBeenCalled();
      expect(ack).toEqual({
        success: false,
        reason: 'rate_limited',
        tripId: 1,
      });
    });
  });
});
