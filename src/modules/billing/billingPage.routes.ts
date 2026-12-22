import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  listBillingPageRules,
  calculateUpgradeProration,
  validateDowngradeEligibility,
} from '@/core/billing/billingPageRules';
import { SubscriptionBillingEngine } from '@/core/integrations/subscriptionBilling';

const pendingSeatAddons = new Map<string, number>();
const BILLING_ROLES = new Set(['OWNER', 'ACCOUNTANT', 'PLANEXI_SUPER_ADMIN', 'SUPER_ADMIN']);

function resolveBillingAuthContext(req: FastifyRequest): {
  organizationId: string;
  userId: string;
  role: string;
} {
  const authUser = (req as any).authUser as
    | { organizationId?: string; userId?: string; role?: string }
    | undefined;
  return {
    organizationId: authUser?.organizationId || '',
    userId: authUser?.userId || '',
    role: authUser?.role || '',
  };
}

export async function registerBillingPageRoutes(app: FastifyInstance) {
  // 1. List all 13 Page 22 Billing Rules
  app.get('/api/v1/billing/rules', async () => {
    const rules = listBillingPageRules();
    return {
      totalRules: rules.length,
      allCompliant: rules.every((r) => r.isCompliant),
      rules,
    };
  });

  // 2. Current Subscription State with Planexi Legal Info
  app.get('/api/v1/billing/current-plan', async (req: FastifyRequest, reply: FastifyReply) => {
    const { organizationId, userId } = resolveBillingAuthContext(req);
    if (!organizationId || !userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    return {
      organizationId,
      requestedByUserId: userId,
      planName: 'Growth plan',
      planId: 'GROWTH',
      priceExcludingVatKobo: 8500000, // ₦85,000.00
      vatAmountKobo: 637500, // ₦6,375.00
      totalGrossKobo: 9137500, // ₦91,375.00
      billingCycle: 'MONTHLY',
      billingDay: '1st of every month',
      nextBillingDate: '2026-12-01',
      seatsUsed: 18,
      seatsAllowed: 25,
      addonSeats: 3,
      addonSeatPriceKobo: 350000, // ₦3,500.00
      paymentMethod: {
        type: 'CARD',
        gateway: 'Paystack',
        maskedCard: 'Zenith Bank Mastercard ending •••• 4419',
        expiry: '08/28',
      },
      directDebitOption: {
        bankName: 'Access Bank Nigeria',
        accountMasked: '•••• 1042',
        mandateStatus: 'PENDING',
        notice: 'Direct debit mandate active within 24 hours. Access continues uninterrupted.',
      },
      planexiLegal: {
        legalName: 'Planexi Technologies Nigeria Limited',
        rcNumber: 'RC-1928471',
        vatNumber: 'TIN-29184710-0001',
      },
    };
  });

  // 3. Upgrade Proration Preview
  app.post('/api/v1/billing/upgrade-preview', async (req: FastifyRequest, reply: FastifyReply) => {
    const { organizationId, userId } = resolveBillingAuthContext(req);
    if (!organizationId || !userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const body = (req.body || {}) as {
      currentPlanKobo?: number;
      targetPlanKobo?: number;
      remainingDays?: number;
    };
    const rawCurrent = body.currentPlanKobo === undefined ? 8500000 : Number(body.currentPlanKobo);
    const rawTarget = body.targetPlanKobo === undefined ? 22000000 : Number(body.targetPlanKobo);
    const rawDays = body.remainingDays === undefined ? 18 : Number(body.remainingDays);
    if (!Number.isFinite(rawCurrent) || !Number.isFinite(rawTarget) || !Number.isFinite(rawDays)) {
      return reply.status(400).send({
        success: false,
        error: 'ValidationError',
        message: 'Numeric fields must be valid finite numbers.',
      });
    }
    const current = Math.max(0, rawCurrent);
    const target = Math.max(current, rawTarget);
    const days = Math.min(31, Math.max(1, rawDays));

    const proration = calculateUpgradeProration(current, target, days, 30);
    return {
      success: true,
      organizationId,
      currentPlanKobo: current,
      targetPlanKobo: target,
      remainingDays: days,
      proration,
      message: `Prorated charge of ₦${(proration.grossKobo / 100).toLocaleString('en-NG', { minimumFractionDigits: 2 })} will be debited via Paystack immediately.`,
    };
  });

  // 4. Downgrade Quota Check
  app.post('/api/v1/billing/downgrade-check', async (req: FastifyRequest, reply: FastifyReply) => {
    const { organizationId, userId } = resolveBillingAuthContext(req);
    if (!organizationId || !userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const body = (req.body || {}) as {
      targetSeatsLimit?: number;
      targetBranchesLimit?: number;
      currentSeats?: number;
      currentBranches?: number;
    };
    const targetSeatsLimit = body.targetSeatsLimit === undefined ? 5 : Number(body.targetSeatsLimit);
    const targetBranchesLimit = body.targetBranchesLimit === undefined ? 1 : Number(body.targetBranchesLimit);
    const currentSeats = body.currentSeats === undefined ? 1 : Number(body.currentSeats);
    const currentBranches = body.currentBranches === undefined ? 1 : Number(body.currentBranches);
    if (
      !Number.isFinite(targetSeatsLimit) ||
      !Number.isFinite(targetBranchesLimit) ||
      !Number.isFinite(currentSeats) ||
      !Number.isFinite(currentBranches)
    ) {
      return reply.status(400).send({
        success: false,
        error: 'ValidationError',
        message: 'Numeric fields must be valid finite numbers.',
      });
    }
    return {
      organizationId,
      ...validateDowngradeEligibility(
        targetSeatsLimit,
        targetBranchesLimit,
        currentSeats,
        currentBranches
      ),
    };
  });

  // 5. Add Seat Add-ons
  app.post('/api/v1/billing/add-seats', async (req: FastifyRequest, reply: FastifyReply) => {
    const { organizationId, userId, role } = resolveBillingAuthContext(req);
    if (!organizationId || !userId || !BILLING_ROLES.has(role.toUpperCase())) {
      return reply.status(401).send({
        success: false,
        message: 'A billing admin for this workspace is required.',
      });
    }
    const body = (req.body || {}) as { seatCount?: number };
    const rawCount = body.seatCount === undefined ? 1 : Number(body.seatCount);
    if (!Number.isFinite(rawCount) || rawCount <= 0) {
      return reply.status(400).send({
        success: false,
        error: 'ValidationError',
        message: 'Numeric fields must be valid finite numbers.',
      });
    }
    const count = Math.min(200, Math.max(1, rawCount));
    const unitPriceKobo = 350000; // ₦3,500
    const totalNetKobo = count * unitPriceKobo;
    const vatKobo = Math.round(totalNetKobo * 0.075);
    const pendingExtraSeats = (pendingSeatAddons.get(organizationId) || 0) + count;
    pendingSeatAddons.set(organizationId, pendingExtraSeats);

    return {
      success: true,
      organizationId,
      requestedByUserId: userId,
      addedSeats: count,
      unitPriceKobo,
      totalNetKobo,
      vatKobo,
      totalGrossKobo: totalNetKobo + vatKobo,
      pendingExtraSeats,
      billingCycleEffect: 'Recorded for the next invoice. Not charged until billing runs.',
    };
  });

  // 6. Dunning Simulator
  app.post('/api/v1/billing/simulate-dunning', async (req: FastifyRequest, reply: FastifyReply) => {
    const { organizationId } = resolveBillingAuthContext(req);
    const body = (req.body || {}) as { daysOverdue?: number };
    const daysOverdue = body.daysOverdue === undefined ? 0 : Number(body.daysOverdue);
    if (!Number.isFinite(daysOverdue) || daysOverdue < 0) {
      return reply.status(400).send({
        success: false,
        error: 'ValidationError',
        message: 'Numeric fields must be valid finite numbers.',
      });
    }
    const initial = {
      organizationId,
      planId: 'GROWTH' as const,
      status: 'ACTIVE' as const,
      activeSeats: 18,
      maxSeats: 25,
    };
    return SubscriptionBillingEngine.evaluateFailedPaymentStage(initial, daysOverdue);
  });
}
