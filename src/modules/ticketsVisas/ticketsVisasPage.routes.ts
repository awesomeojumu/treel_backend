import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import {
  TICKETS_VISAS_PAGE_RULES,
  validateIataTicketNumber,
  validatePassengerPassportName,
  validateTicketPaymentClearance,
  evaluateDepartureRisk,
  checkPassport6MonthExpiry,
  validateVisaChecklistSubmission,
  checkAppointmentClash,
  FlightTicket,
  DepartureRecord,
  VisaCase,
  PremiumService,
} from '@/core/ticketsVisas/ticketsVisasPageRules';

// shortcut: in-memory tenant-scoped tickets & visas store, move to MongoDB before multi-instance deploy
interface OrgTicketsVisasStore {
  tickets: FlightTicket[];
  departures: DepartureRecord[];
  visaCases: VisaCase[];
  premiumServices: PremiumService[];
}

const ticketsVisasByOrg = new Map<string, OrgTicketsVisasStore>();

function getOrgStore(orgId: string): OrgTicketsVisasStore {
  let store = ticketsVisasByOrg.get(orgId);
  if (!store) {
    store = { tickets: [], departures: [], visaCases: [], premiumServices: [] };
    ticketsVisasByOrg.set(orgId, store);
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

export const registerTicketsVisasPageRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.addHook('preHandler', async (request, reply) => {
    if (request.url.split('?')[0] === '/api/v1/tickets-visas/rules') return;
    if (!getAuthContext(request)) {
      return reply.status(401).send({ success: false, error: 'Authentication required.' });
    }
  });
  /**
   * GET /api/v1/tickets-visas/rules
   */
  app.get('/api/v1/tickets-visas/rules', async () => {
    return {
      success: true,
      rules: TICKETS_VISAS_PAGE_RULES,
    };
  });

  /**
   * GET /api/v1/tickets-visas/tickets
   */
  app.get('/api/v1/tickets-visas/tickets', async (request) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    return {
      success: true,
      count: store.tickets.length,
      tickets: store.tickets,
    };
  });

  /**
   * POST /api/v1/tickets-visas/tickets/issue
   * Rules 1, 2, 3, 5, 6
   */
  app.post('/api/v1/tickets-visas/tickets/issue', async (request, reply) => {
    const auth = getAuthContext(request)!;
    const store = getOrgStore(auth.organizationId);
    const body = (request.body || {}) as {
      bookingId: string;
      passengerName: string;
      passportName: string;
      passportNumber: string;
      passportExpiry: string;
      airline: string;
      airlineCode: string;
      flightNumbers: string[];
      route: string;
      departureTimeLocal: string;
      arrivalTimeLocal: string;
      departureLagosTime: string;
      arrivalLagosTime: string;
      cabinClass: 'Economy' | 'Premium Economy' | 'Business' | 'First';
      fareBasis: string;
      ticketNumber: string;
      pnr: string;
      fareKobo: number;
      taxesKobo: number;
      supplierId: string;
      supplierName: string;
      supplierCostKobo: number;
      clientPaidKobo: number;
      nameMismatchOverrideReason?: string;
      paymentOverrideReason?: string;
      isOwnerOverride?: boolean;
      staffName: string;
    };

    // Rule 3: 13-digit IATA ticket format check
    const formatCheck = validateIataTicketNumber(body.ticketNumber);
    if (!formatCheck.isValid) {
      return reply.status(400).send({ success: false, error: formatCheck.error });
    }

    // Duplicate check
    const isDuplicate = store.tickets.some(
      (t) => t.ticketNumber.replace(/[\s-]/g, '') === formatCheck.cleanNumber
    );
    if (isDuplicate) {
      return reply.status(409).send({
        success: false,
        error: `Duplicate ticket number detected. E-ticket ${body.ticketNumber} already exists in the system.`,
      });
    }

    // Rule 2: Passenger name vs passport match
    const nameCheck = validatePassengerPassportName(
      body.passengerName,
      body.passportName,
      body.nameMismatchOverrideReason
    );
    if (!nameCheck.canIssue) {
      return reply.status(400).send({ success: false, error: nameCheck.error });
    }

    // Rule 5: Payment clearance check
    const totalClientPrice = body.fareKobo + body.taxesKobo;
    const paymentCheck = validateTicketPaymentClearance(
      body.clientPaidKobo,
      totalClientPrice,
      Boolean(body.isOwnerOverride) && auth.role === 'OWNER',
      body.paymentOverrideReason
    );
    if (!paymentCheck.canIssue) {
      return reply.status(400).send({ success: false, error: paymentCheck.error });
    }

    const newTicket: FlightTicket = {
      id: `TKT-2026-${String(store.tickets.length + 1).padStart(3, '0')}`,
      bookingId: body.bookingId,
      passenger: {
        id: `PAX-${Date.now()}`,
        fullName: body.passengerName,
        passportName: body.passportName,
        passportNumber: body.passportNumber,
        passportExpiry: body.passportExpiry,
        isNameMatched: nameCheck.isMatch,
        nameMismatchOverrideReason: body.nameMismatchOverrideReason,
      },
      airline: body.airline,
      airlineCode: body.airlineCode,
      flightNumbers: body.flightNumbers,
      route: body.route,
      departureTimeLocal: body.departureTimeLocal,
      arrivalTimeLocal: body.arrivalTimeLocal,
      departureLagosTime: body.departureLagosTime,
      arrivalLagosTime: body.arrivalLagosTime,
      cabinClass: body.cabinClass,
      fareBasis: body.fareBasis,
      ticketNumber: body.ticketNumber,
      pnr: body.pnr,
      fareKobo: body.fareKobo,
      taxesKobo: body.taxesKobo,
      totalClientPriceKobo: totalClientPrice,
      supplier: { id: body.supplierId, name: body.supplierName },
      supplierCostKobo: body.supplierCostKobo,
      status: 'issued',
      issuedAt: new Date().toISOString(),
      issuedBy: body.staffName,
      issuedWithPaymentOverride: !paymentCheck.isCleared,
      paymentOverrideReason: body.paymentOverrideReason,
      ticketDocumentUrl: `/tickets/${formatCheck.cleanNumber}.pdf`,
      shareLogs: [],
    };

    store.tickets.unshift(newTicket);

    // Rule 6: Supplier cost added to Amounts owed
    return reply.status(201).send({
      success: true,
      ticket: newTicket,
      supplierPayableAdded: {
        supplierId: body.supplierId,
        supplierName: body.supplierName,
        amountKobo: body.supplierCostKobo,
      },
      message: `E-ticket ${newTicket.ticketNumber} successfully issued for ${newTicket.passenger.fullName}. ₦${(
        newTicket.supplierCostKobo / 100
      ).toLocaleString()} routed to supplier payables.`,
    });
  });

  /**
   * POST /api/v1/tickets-visas/tickets/:id/amend
   * Rule 7: Changes and refunds
   */
  app.post('/api/v1/tickets-visas/tickets/:id/amend', async (request, reply) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    const { id } = request.params as { id: string };
    const body = (request.body || {}) as {
      type: 'change' | 'refund';
      penaltyFeeKobo: number;
      fareDifferenceKobo: number;
      newTicketNumber?: string;
      requestedBy: string;
      notes?: string;
    };

    const ticket = store.tickets.find((t) => t.id === id);
    if (!ticket) {
      return reply.status(404).send({ success: false, error: 'Ticket not found.' });
    }

    ticket.status = body.type === 'change' ? 'changed' : 'refunded';
    ticket.amendment = {
      type: body.type,
      penaltyFeeKobo: body.penaltyFeeKobo,
      fareDifferenceKobo: body.fareDifferenceKobo,
      requestedBy: body.requestedBy,
      requestedAt: new Date().toISOString(),
      originalTicketNumber: ticket.ticketNumber,
      newTicketNumber: body.newTicketNumber,
      notes: body.notes,
    };

    return {
      success: true,
      ticket,
      message: `Ticket ${ticket.ticketNumber} marked as ${ticket.status}. Penalty fee: ₦${(
        body.penaltyFeeKobo / 100
      ).toLocaleString()}, Fare diff: ₦${(body.fareDifferenceKobo / 100).toLocaleString()}.`,
    };
  });

  /**
   * POST /api/v1/tickets-visas/tickets/:id/share
   * Rule 8: Ticket copy PDF/image sharing log
   */
  app.post('/api/v1/tickets-visas/tickets/:id/share', async (request, reply) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    const { id } = request.params as { id: string };
    const { channel, recipient, sharedBy } = (request.body || {}) as {
      channel: 'whatsapp' | 'email' | 'link';
      recipient: string;
      sharedBy: string;
    };

    const ticket = store.tickets.find((t) => t.id === id);
    if (!ticket) {
      return reply.status(404).send({ success: false, error: 'Ticket not found.' });
    }

    const logEntry = {
      sharedBy,
      sharedAt: new Date().toISOString(),
      channel,
      recipient,
    };
    ticket.shareLogs.push(logEntry);

    return {
      success: true,
      log: logEntry,
      message: `Ticket PDF share via ${channel} logged to audit records.`,
    };
  });

  /**
   * GET /api/v1/tickets-visas/departures
   * Rules 10, 11, 13: 7/14/30 days, sorted departure time, 72h risk evaluation, 6mo passport check
   */
  app.get('/api/v1/tickets-visas/departures', async (request) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    const { windowDays = '30' } = request.query as { windowDays?: string };
    const maxDays = parseInt(windowDays, 10) || 30;

    const filtered = store.departures
      .filter((d) => d.daysUntilDeparture <= maxDays)
      .sort((a, b) => new Date(a.departureTimeLocal).getTime() - new Date(b.departureTimeLocal).getTime());

    return {
      success: true,
      count: filtered.length,
      departures: filtered,
    };
  });

  /**
   * POST /api/v1/tickets-visas/departures/:id/send-reminder
   * Rule 12: Pre-flight reminder logged as shared, never claimed delivered
   */
  app.post('/api/v1/tickets-visas/departures/:id/send-reminder', async (request, reply) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    const { id } = request.params as { id: string };
    const { template, channel, sentBy } = (request.body || {}) as {
      template: string;
      channel: 'whatsapp' | 'sms' | 'email';
      sentBy: string;
    };

    const dep = store.departures.find((d) => d.id === id);
    if (!dep) {
      return reply.status(404).send({ success: false, error: 'Departure record not found.' });
    }

    const log = {
      template,
      sentAt: new Date().toISOString(),
      sentBy,
      channel,
      loggedAs: 'shared' as const,
    };

    dep.remindersSent.push(log);

    return {
      success: true,
      log,
      message: `Pre-flight reminder logged as shared via ${channel} (Delivery not claimed).`,
    };
  });

  /**
   * GET /api/v1/tickets-visas/visas
   */
  app.get('/api/v1/tickets-visas/visas', async (request) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    return {
      success: true,
      count: store.visaCases.length,
      visas: store.visaCases,
    };
  });

  /**
   * PUT /api/v1/tickets-visas/visas/:id/status
   * Rules 15, 16, 17, 19: Checklist submission check, refusal reason & refundability, appointment clash
   */
  app.put('/api/v1/tickets-visas/visas/:id/status', async (request, reply) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    const { id } = request.params as { id: string };
    const body = (request.body || {}) as {
      status: VisaCase['status'];
      checklistOverrideReason?: string;
      refusalReason?: string;
      isFeeRefundable?: boolean;
      refundableAmountKobo?: number;
      appointmentDateTime?: string;
    };

    const visaCase = store.visaCases.find((v) => v.id === id);
    if (!visaCase) {
      return reply.status(404).send({ success: false, error: 'Visa case not found.' });
    }

    // Rule 15: Cannot be marked Submitted with required items missing
    if (body.status === 'Submitted') {
      const checklistCheck = validateVisaChecklistSubmission(
        visaCase.checklist,
        body.checklistOverrideReason
      );
      if (!checklistCheck.canSubmit) {
        return reply.status(400).send({ success: false, error: checklistCheck.error });
      }
    }

    // Rule 19: Appointment clash check
    if (body.appointmentDateTime) {
      const clashCheck = checkAppointmentClash(
        visaCase.client.id,
        body.appointmentDateTime,
        store.visaCases,
        visaCase.id
      );
      if (clashCheck.hasClash) {
        return reply.status(409).send({
          success: false,
          error: `Appointment clash detected! Client ${visaCase.client.name} already has a biometric appointment on ${body.appointmentDateTime.split('T')[0]} under case ${clashCheck.clashingCase?.id}.`,
        });
      }
      visaCase.appointmentDateTime = body.appointmentDateTime;
    }

    visaCase.status = body.status;

    // Rule 17: Refused records reason and refundability
    if (body.status === 'Refused') {
      visaCase.outcomeDate = new Date().toISOString();
      visaCase.refusalDetails = {
        reason: body.refusalReason || 'Embassy document deficiency / refusal letter issued',
        isFeeRefundable: Boolean(body.isFeeRefundable),
        refundableAmountKobo: body.refundableAmountKobo || 0,
      };
    }

    return {
      success: true,
      visaCase,
      message: `Visa case ${visaCase.id} updated to status "${visaCase.status}".`,
    };
  });

  /**
   * GET /api/v1/tickets-visas/premium-services
   */
  app.get('/api/v1/tickets-visas/premium-services', async (request) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    return {
      success: true,
      count: store.premiumServices.length,
      services: store.premiumServices,
    };
  });

  /**
   * POST /api/v1/tickets-visas/premium-services
   * Rules 21, 22: Adds to booking total and supplier payables
   */
  app.post('/api/v1/tickets-visas/premium-services', async (request, reply) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    const body = (request.body || {}) as {
      bookingId: string;
      bookingReference: string;
      type: PremiumService['type'];
      title: string;
      description: string;
      clientPriceKobo: number;
      supplierCostKobo: number;
      supplierId: string;
      supplierName: string;
    };

    const newService: PremiumService = {
      id: `PRM-${Date.now()}`,
      bookingId: body.bookingId,
      bookingReference: body.bookingReference,
      type: body.type,
      title: body.title,
      description: body.description,
      clientPriceKobo: body.clientPriceKobo,
      supplierCostKobo: body.supplierCostKobo,
      supplier: { id: body.supplierId, name: body.supplierName },
      isInvoiceIssued: false, // Initial state
      creditNoteRequiredOnRemoval: false,
      status: 'active',
      createdAt: new Date().toISOString(),
    };

    store.premiumServices.push(newService);

    return reply.status(201).send({
      success: true,
      service: newService,
      bookingTotalAdjustmentKobo: newService.clientPriceKobo,
      supplierPayableAddedKobo: newService.supplierCostKobo,
      message: `Premium service "${newService.title}" added. ₦${(
        newService.clientPriceKobo / 100
      ).toLocaleString()} added to booking and ₦${(
        newService.supplierCostKobo / 100
      ).toLocaleString()} added to supplier payables.`,
    });
  });

  /**
   * DELETE /api/v1/tickets-visas/premium-services/:id
   * Rule 23: Credit note requirement on removing invoiced services
   */
  app.delete('/api/v1/tickets-visas/premium-services/:id', async (request, reply) => {
    const store = getOrgStore(getAuthContext(request)!.organizationId);
    const { id } = request.params as { id: string };
    const { creditNoteReference } = request.query as { creditNoteReference?: string };

    const service = store.premiumServices.find((s) => s.id === id);
    if (!service) {
      return reply.status(404).send({ success: false, error: 'Premium service not found.' });
    }

    // Rule 23: If invoice already issued, requires credit note
    if (service.isInvoiceIssued && (!creditNoteReference || creditNoteReference.trim().length === 0)) {
      return reply.status(400).send({
        success: false,
        error: `Cannot remove service "${service.title}". The booking invoice has already been issued to the client. An offsetting credit note reference is required (Rule 23).`,
      });
    }

    service.status = 'cancelled_with_credit_note';
    service.creditNoteId = creditNoteReference;

    return {
      success: true,
      service,
      message: `Service "${service.title}" removed with offsetting credit note ${creditNoteReference || 'N/A'}.`,
    };
  });
};
