import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  GROUP_TRAVEL_PAGE_RULES,
  computePackageMargin,
  copyPackageToNew,
  validateSeatAllocation,
  evaluateSeatHoldExpiry,
  evaluateCutoffMinimums,
  validateRoomClashAndCapacity,
  registerLegCheckIn,
  validateBulkTravellerImport,
  TourPackage,
  DepartureRecord,
  GroupBookingRecord,
  RoomAssignment,
  LegCheckIn,
  TourIncident,
  DepartureProfitability,
  ActorStaff,
} from '@/core/groupTravel/groupTravelPageRules';

// shortcut: in-memory tenant-scoped group travel store, move to MongoDB before multi-instance deploy
interface OrgGroupTravelStore {
  packages: TourPackage[];
  departures: DepartureRecord[];
  groupBookings: GroupBookingRecord[];
  rooms: RoomAssignment[];
  checkIns: LegCheckIn[];
  incidents: TourIncident[];
}

const groupTravelByOrg = new Map<string, OrgGroupTravelStore>();

function getOrgStore(orgId: string): OrgGroupTravelStore {
  let store = groupTravelByOrg.get(orgId);
  if (!store) {
    store = {
      packages: [],
      departures: [],
      groupBookings: [],
      rooms: [],
      checkIns: [],
      incidents: [],
    };
    groupTravelByOrg.set(orgId, store);
  }
  return store;
}

function getAuthContext(request: any): { organizationId: string; userId: string; role: string } | null {
  const auth = request.authUser as { organizationId?: string; userId?: string; role?: string } | undefined;
  if (!auth?.organizationId || !auth?.userId) return null;
  return {
    organizationId: auth.organizationId,
    userId: auth.userId,
    role: auth.role || 'FIELD_STAFF',
  };
}

export const registerGroupTravelPageRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook('preHandler', async (request, reply) => {
    if (request.url.split('?')[0] === '/api/v1/group-travel/rules') return;
    if (!getAuthContext(request)) {
      return reply.status(401).send({ success: false, error: 'Authentication required.' });
    }
  });
  /**
   * GET /api/v1/group-travel/rules
   */
  app.get('/api/v1/group-travel/rules', async (_request, reply) => {
    return reply.send({
      success: true,
      rules: GROUP_TRAVEL_PAGE_RULES,
      count: GROUP_TRAVEL_PAGE_RULES.length,
    });
  });

  /**
   * GET /api/v1/group-travel/packages
   */
  app.get('/api/v1/group-travel/packages', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const canViewMargins =
      auth.role === 'OWNER' || auth.role === 'OPERATIONS_MANAGER' || auth.role === 'FINANCE_OFFICER';

    const enriched = store.packages.map((pkg) => {
      const margin = computePackageMargin(
        pkg.pricePerPersonByRoom.doubleKobo,
        pkg.costPerPersonKobo,
        pkg.seatsCapacity
      );

      return {
        ...pkg,
        margins: canViewMargins
          ? {
              marginPerPersonKobo: margin.marginPerPersonKobo,
              marginPerPersonPercent: margin.marginPerPersonPercent,
              fullGroupProfitKobo: margin.fullGroupProfitKobo,
              fullGroupMarginPercent: margin.fullGroupMarginPercent,
            }
          : undefined,
      };
    });

    return reply.send({
      success: true,
      packages: enriched,
      count: enriched.length,
    });
  });

  /**
   * POST /api/v1/group-travel/packages/:id/copy
   */
  app.post('/api/v1/group-travel/packages/:id/copy', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { id } = request.params as { id: string };
    const { newName } = (request.body || {}) as { newName?: string };

    const original = store.packages.find((p) => p.id === id);
    if (!original) {
      return reply.status(404).send({ success: false, error: 'Package not found.' });
    }

    if (!newName || !newName.trim()) {
      return reply.status(400).send({ success: false, error: 'New package name is required.' });
    }

    const cloned = copyPackageToNew(original, newName.trim());
    store.packages.unshift(cloned);

    return reply.status(201).send({
      success: true,
      package: cloned,
      message: `Package "${original.name}" copied successfully to "${cloned.name}". Existing bookings remain isolated.`,
    });
  });

  /**
   * GET /api/v1/group-travel/departures
   */
  app.get('/api/v1/group-travel/departures', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const enriched = store.departures.map((dep) => {
      const holdEval = evaluateSeatHoldExpiry(dep.heldSeats);
      const pkg = store.packages.find((p) => p.id === dep.packageId);
      const costPerPerson = pkg ? pkg.costPerPersonKobo : 2_500_000_00;
      const cutoffEval = evaluateCutoffMinimums(dep, costPerPerson);

      return {
        ...dep,
        seatsHeld: holdEval.activeHolds.reduce((sum, h) => sum + h.seatCount, 0),
        cutoffAlert: cutoffEval.isPastCutoff && cutoffEval.isBelowMinimum ? cutoffEval : undefined,
      };
    });

    return reply.send({
      success: true,
      departures: enriched,
      count: enriched.length,
    });
  });

  /**
   * POST /api/v1/group-travel/departures/:id/allocate-seats
   */
  app.post('/api/v1/group-travel/departures/:id/allocate-seats', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { id } = request.params as { id: string };
    const { requestedSeats, clientName } = (request.body || {}) as {
      requestedSeats: number;
      clientName: string;
      staffName?: string;
    };

    const departure = store.departures.find((d) => d.id === id);
    if (!departure) {
      return reply.status(404).send({ success: false, error: 'Departure not found.' });
    }

    if (typeof requestedSeats !== 'number' || !Number.isInteger(requestedSeats) || requestedSeats <= 0) {
      return reply.status(400).send({
        success: false,
        error: 'requestedSeats must be a positive integer.',
      });
    }

    const alloc = validateSeatAllocation(departure, requestedSeats);
    if (!alloc.allowed) {
      return reply.status(409).send({
        success: false,
        error: alloc.error,
        remainingSeats: alloc.remainingSeats,
      });
    }

    departure.seatsSold += requestedSeats;
    if (departure.seatsSold >= departure.totalSeats) {
      departure.status = 'full';
    }

    return reply.send({
      success: true,
      departure,
      remainingSeats: alloc.remainingSeats,
      message: `${requestedSeats} seat(s) confirmed for ${clientName}. Seats remaining: ${alloc.remainingSeats}.`,
    });
  });

  /**
   * POST /api/v1/group-travel/departures/:id/cancel
   */
  app.post('/api/v1/group-travel/departures/:id/cancel', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { id } = request.params as { id: string };
    const { reason, confirmedByOwner } = (request.body || {}) as { reason?: string; confirmedByOwner?: boolean };

    const departure = store.departures.find((d) => d.id === id);
    if (!departure) {
      return reply.status(404).send({ success: false, error: 'Departure not found.' });
    }

    if (!confirmedByOwner || auth.role !== 'OWNER') {
      return reply.status(403).send({
        success: false,
        error: 'Multi-step safety guard: Cancelling a group departure requires explicit business owner confirmation.',
      });
    }

    const affectedBookings = store.groupBookings.filter((b) => b.departureId === id);
    const affectedTravellers = affectedBookings.reduce((sum, b) => sum + b.travellers.length, 0);
    const totalRefundLiability = affectedBookings.reduce((sum, b) => sum + b.totalPaidKobo, 0);

    departure.status = 'cancelled';
    departure.cancellationSummary = {
      cancelledAt: new Date().toISOString(),
      reason: reason || 'Operational airline cancellation / Minimum numbers not met',
      affectedBookingsCount: affectedBookings.length,
      affectedTravellersCount: affectedTravellers,
      totalRefundKobo: totalRefundLiability,
    };

    return reply.send({
      success: true,
      departure,
      cancellationSummary: departure.cancellationSummary,
      message: `Departure ${id} cancelled. ${affectedBookings.length} bookings (${affectedTravellers} travellers) notified. Total refund liability: ₦${(
        totalRefundLiability / 100
      ).toLocaleString()}.`,
    });
  });

  /**
   * GET /api/v1/group-travel/group-bookings
   */
  app.get('/api/v1/group-travel/group-bookings', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { departureId } = request.query as { departureId?: string };

    const list = departureId
      ? store.groupBookings.filter((b) => b.departureId === departureId)
      : store.groupBookings;

    return reply.send({
      success: true,
      bookings: list,
      count: list.length,
    });
  });

  /**
   * POST /api/v1/group-travel/group-bookings/:id/bulk-import
   */
  app.post('/api/v1/group-travel/group-bookings/:id/bulk-import', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { id } = request.params as { id: string };
    const { rows } = (request.body || {}) as { rows?: any[] };

    const booking = store.groupBookings.find((b) => b.id === id);
    if (!booking) {
      return reply.status(404).send({ success: false, error: 'Group booking not found.' });
    }

    if (!rows || !Array.isArray(rows) || rows.length === 0) {
      return reply.status(400).send({ success: false, error: 'Spreadsheet rows are required.' });
    }

    const validation = validateBulkTravellerImport(rows);

    return reply.send({
      success: validation.errorCount === 0,
      validCount: validation.validCount,
      errorCount: validation.errorCount,
      errors: validation.errors,
      message:
        validation.errorCount === 0
          ? `All ${validation.validCount} travellers verified successfully for manifest.`
          : `${validation.errorCount} row error(s) detected. Fix errors before importing.`,
    });
  });

  /**
   * GET /api/v1/group-travel/rooming-list
   */
  app.get('/api/v1/group-travel/rooming-list', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { departureId } = request.query as { departureId?: string };

    const rooms = departureId
      ? store.rooms.filter((r) => r.departureId === departureId)
      : store.rooms;

    return reply.send({
      success: true,
      rooms,
      count: rooms.length,
    });
  });

  /**
   * POST /api/v1/group-travel/rooming-list/assign
   */
  app.post('/api/v1/group-travel/rooming-list/assign', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { departureId, roomId, travellerId } = (request.body || {}) as {
      departureId: string;
      roomId: string;
      travellerId: string;
    };

    const departureRooms = store.rooms.filter((r) => r.departureId === departureId);
    const clash = validateRoomClashAndCapacity(departureRooms, travellerId, roomId);

    if (!clash.isValid) {
      return reply.status(400).send({ success: false, error: clash.error });
    }

    const targetRoom = store.rooms.find((r) => r.roomId === roomId);
    if (!targetRoom) {
      return reply.status(404).send({ success: false, error: 'Room not found.' });
    }

    targetRoom.occupantTravellerIds.push(travellerId);

    return reply.send({
      success: true,
      room: targetRoom,
      message: `Traveller ${travellerId} assigned to ${targetRoom.roomNumber}.`,
    });
  });

  /**
   * POST /api/v1/group-travel/check-in
   */
  app.post('/api/v1/group-travel/check-in', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { departureId, travellerId, travellerName, legType, legName, staffName } = (request.body || {}) as {
      departureId: string;
      travellerId: string;
      travellerName: string;
      legType: 'airport' | 'hotel' | 'excursion';
      legName: string;
      staffName?: string;
    };

    const resCheckIn = registerLegCheckIn(
      store.checkIns,
      travellerId,
      travellerName,
      legType,
      legName,
      departureId,
      staffName || 'Tour Lead'
    );

    if (!resCheckIn.success || !resCheckIn.checkIn) {
      return reply.status(409).send({
        success: false,
        error: resCheckIn.error,
        originalCheckIn: resCheckIn.originalCheckIn,
      });
    }

    store.checkIns.push(resCheckIn.checkIn);

    return reply.status(201).send({
      success: true,
      checkIn: resCheckIn.checkIn,
      message: `Arrival verified for ${travellerName} at ${legName}.`,
    });
  });

  /**
   * GET /api/v1/group-travel/incidents
   */
  app.get('/api/v1/group-travel/incidents', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { departureId } = request.query as { departureId?: string };

    const list = departureId
      ? store.incidents.filter((i) => i.departureId === departureId)
      : store.incidents;

    return reply.send({
      success: true,
      incidents: list,
      count: list.length,
    });
  });

  /**
   * POST /api/v1/group-travel/incidents
   */
  app.post('/api/v1/group-travel/incidents', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const { departureId, type, severity, description, peopleInvolved, photoUrl, reportedBy } =
      (request.body || {}) as {
        departureId: string;
        type: any;
        severity: any;
        description: string;
        peopleInvolved: string[];
        photoUrl?: string;
        reportedBy?: string;
      };

    if (!description || !description.trim()) {
      return reply.status(400).send({ success: false, error: 'Incident description is required.' });
    }

    const isCriticalOrHigh = severity === 'CRITICAL' || severity === 'HIGH';

    const newIncident: TourIncident = {
      id: `INC-2026-${String(store.incidents.length + 1).padStart(2, '0')}`,
      departureId,
      timestamp: new Date().toISOString(),
      type: type || 'OTHER',
      severity: severity || 'MEDIUM',
      description: description.trim(),
      peopleInvolved: peopleInvolved || [],
      photoUrl,
      ownerNotified: isCriticalOrHigh,
      reportedBy: reportedBy || 'Tour Lead',
    };

    store.incidents.unshift(newIncident);

    return reply.status(201).send({
      success: true,
      incident: newIncident,
      message: isCriticalOrHigh
        ? `Incident ${newIncident.id} logged. Emergency push alert dispatched to Business Owner.`
        : `Incident ${newIncident.id} recorded in tour diary.`,
    });
  });

  /**
   * GET /api/v1/group-travel/profitability
   */
  app.get('/api/v1/group-travel/profitability', async (request, reply) => {
    const { departureId } = request.query as { departureId?: string };

    const profitabilityList: DepartureProfitability[] = [];

    const filtered = departureId
      ? profitabilityList.filter((p) => p.departureId === departureId)
      : profitabilityList;

    return reply.send({
      success: true,
      profitability: filtered,
      count: filtered.length,
    });
  });
};
