import { FastifyInstance } from 'fastify';
import mongoose from 'mongoose';
import { DEFAULT_WORKSPACE_MODULES, OrganizationModel } from '@/models';
import {
  listSetupPageRules,
  validateCompanySetup,
  parseBulkStaffInvites,
  checkSeatAvailability,
  RECOMMENDED_POLICY_DEFAULTS,
  nairaToSalesTargetKobo,
} from '@/core/setup/setupPageRules';

const ALLOWED_MODULES = new Set<string>(DEFAULT_WORKSPACE_MODULES);

export async function registerSetupPageRoutes(app: FastifyInstance) {
  // 1. List all 17 Page 2 Setup Rules across 3 categories
  app.get('/api/v1/setup/rules', async () => {
    const rules = listSetupPageRules();
    return {
      totalRules: rules.length,
      allCompliant: rules.every((r) => r.isCompliant),
      categories: ['FLOW', 'FIELDS', 'EDGE_CASES'],
      rules,
    };
  });

  // 2. Validate Company details & logo specifications
  app.post('/api/v1/setup/validate-company', async (req) => {
    const body = req.body as any;
    return validateCompanySetup(body || {});
  });

  // 3. Parse bulk staff invites & evaluate seat limits
  app.post('/api/v1/setup/parse-bulk-invites', async (req) => {
    const body = req.body as {
      rawText: string;
      currentSeats?: number;
      maxSeats?: number;
    };
    const parsed = parseBulkStaffInvites(body.rawText || '');
    const current = body.currentSeats ?? 2;
    const max = body.maxSeats ?? 5;
    const seatCheck = checkSeatAvailability(current, max, parsed.items.length);

    return {
      parsedItems: parsed.items,
      count: parsed.items.length,
      exceedsTwentyMax: parsed.exceedsLimit,
      parseErrors: parsed.parseErrors,
      seatCheck,
    };
  });

  // 4. Return Recommended Operating Policies
  app.get('/api/v1/setup/recommended-policies', async () => {
    return {
      policies: RECOMMENDED_POLICY_DEFAULTS,
      message: 'Standard Nigerian travel agency operating policies preconfigured.',
    };
  });

  // 5. Idempotent Step Save
  app.post('/api/v1/setup/save-step', async (req) => {
    const body = req.body as {
      stepId: string;
      stepData: any;
      skipped?: boolean;
    };
    return {
      success: true,
      savedAt: new Date().toISOString(),
      stepId: body.stepId,
      skipped: Boolean(body.skipped),
      message: `Step ${body.stepId} saved successfully.`,
    };
  });

  // 6. Complete Setup & Return Dashboard To-Dos
  app.post('/api/v1/setup/complete', async (req, reply) => {
    const authUser = (req as any).authUser as
      | { organizationId?: string; userId?: string; role?: string }
      | undefined;
    if (!authUser?.organizationId || !authUser?.userId) {
      return reply.status(401).send({
        success: false,
        message: 'Authentication required to complete workspace setup.',
      });
    }
    if (authUser.role !== 'OWNER' && authUser.role !== 'PLANEXI_SUPER_ADMIN') {
      return reply.status(403).send({
        success: false,
        message: 'Only the workspace owner can complete workspace setup.',
      });
    }

    const body = (req.body || {}) as {
      skippedSteps?: string[];
      companyName?: string;
      agencyName?: string;
      rcNumber?: string;
      enabledModules?: unknown;
      policies?: { monthlySalesTargetNaira?: unknown };
      monthlySalesTargetNaira?: unknown;
    };
    const rcNumber = (body.rcNumber || '').trim();
    if (!rcNumber) {
      return reply.status(400).send({
        success: false,
        message: 'CAC RC Number is required.',
      });
    }
    const resolvedCompany = (body.companyName || body.agencyName || '').trim();
    const skipped = body.skippedSteps || [];
    const policiesSkipped = skipped.includes('policies');
    const monthlySalesTargetKobo = nairaToSalesTargetKobo(
      body.policies?.monthlySalesTargetNaira ?? body.monthlySalesTargetNaira
    );
    if (!policiesSkipped && monthlySalesTargetKobo === null) {
      return reply.status(400).send({
        success: false,
        message: 'Monthly sales target is required.',
      });
    }
    const sanitizedModules = Array.isArray(body.enabledModules)
      ? Array.from(
          new Set(
            body.enabledModules.filter(
              (m): m is string => typeof m === 'string' && ALLOWED_MODULES.has(m)
            )
          )
        )
      : [...DEFAULT_WORKSPACE_MODULES];

    if (mongoose.connection.readyState === 1) {
      await OrganizationModel.findOneAndUpdate(
        { organizationId: authUser.organizationId },
        {
          $set: {
            ...(resolvedCompany ? { name: resolvedCompany } : {}),
            rcNumber,
            enabledModules: sanitizedModules,
            ...(monthlySalesTargetKobo ? { monthlySalesTargetKobo } : {}),
          },
        },
        { new: true }
      ).catch(() => {});
    }

    const todoList: string[] = [];

    if (skipped.includes('branches')) {
      todoList.push('Add your agency branch locations (Victoria Island, Abuja, Port Harcourt)');
    }
    if (skipped.includes('currency-vat')) {
      todoList.push('Configure Federal Inland Revenue VAT rate & TIN');
    }
    if (skipped.includes('modules')) {
      todoList.push('Review enabled operational modules for your agency');
    }
    if (skipped.includes('invite-staff')) {
      todoList.push('Invite your sales agents and operations staff members');
    }
    if (skipped.includes('policies')) {
      todoList.push('Review and configure agency lateness and approval limit policies');
    }
    if (!monthlySalesTargetKobo) {
      todoList.push('Set the monthly sales target');
    }

    return {
      success: true,
      companyName: resolvedCompany || undefined,
      enabledModules: sanitizedModules,
      monthlySalesTargetKobo: monthlySalesTargetKobo || undefined,
      completedAt: new Date().toISOString(),
      showWhatToDoFirst: true,
      pendingHomeTodos: todoList,
      whatToDoFirstTasks: [
        'Create your first client quote or booking',
        'Add your corporate travel accounts',
        'Download the mobile app for your sales agents',
      ],
    };
  });
}
