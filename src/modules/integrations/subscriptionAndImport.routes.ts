import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import {
  SubscriptionBillingEngine,
  SUPPORTED_NIGERIAN_DIRECT_DEBIT_BANKS,
} from '@/core/integrations/subscriptionBilling';
import { DataImportEngine, ImportEntityType } from '@/core/integrations/dataImport';
import { PlanId } from '@/core/platform/layers';

const FORMULA_INJECTION_REGEX = /^[=+\-@\t\r]/;
const PHONE_NUMBER_REGEX = /^\+\d[\d\s\-()]{5,}$/;
const SIGNED_NUMBER_REGEX = /^[+-]?\d+(\.\d+)?$/;

export function sanitizeCsvFormulaString(val: unknown): string {
  if (typeof val !== 'string') return val == null ? '' : String(val);
  const trimmed = val.trimStart();
  const unsafe = FORMULA_INJECTION_REGEX.test(val) || FORMULA_INJECTION_REGEX.test(trimmed);
  if (!unsafe) return val;
  if (PHONE_NUMBER_REGEX.test(trimmed) || SIGNED_NUMBER_REGEX.test(trimmed)) {
    return val;
  }
  return `'${val}`;
}

const BLOCKED_IMPORT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function sanitizeImportRecord<T extends Record<string, unknown>>(rec: T): T {
  if (!rec || typeof rec !== 'object') return rec;
  const out: Record<string, unknown> = Object.create(null);
  for (const [key, value] of Object.entries(rec)) {
    if (BLOCKED_IMPORT_KEYS.has(key)) continue;
    const cleanKey = sanitizeCsvFormulaString(key);
    if (BLOCKED_IMPORT_KEYS.has(cleanKey)) continue;
    if (typeof value === 'string') {
      out[cleanKey] = sanitizeCsvFormulaString(value);
    } else if (Array.isArray(value)) {
      out[cleanKey] = value.map((item) => {
        if (typeof item === 'string') return sanitizeCsvFormulaString(item);
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          return sanitizeImportRecord(item as Record<string, unknown>);
        }
        return item;
      });
    } else if (value && typeof value === 'object') {
      out[cleanKey] = sanitizeImportRecord(value as Record<string, unknown>);
    } else {
      out[cleanKey] = value;
    }
  }
  return out as T;
}

function resolveTenantContext(request: FastifyRequest): { orgId: string; userId: string } {
  const authUser = (request as any).authUser as
    | { organizationId?: string; userId?: string }
    | undefined;
  const orgId = authUser?.organizationId || '';
  const userId = authUser?.userId || '';
  return { orgId, userId };
}

function requireTenant(
  request: FastifyRequest,
  reply: FastifyReply
): { orgId: string; userId: string } | null {
  const tenant = resolveTenantContext(request);
  if (!tenant.orgId || !tenant.userId) {
    reply.status(401).send({ success: false, message: 'Authentication required.' });
    return null;
  }
  return tenant;
}

export async function registerSubscriptionAndImportRoutes(app: FastifyInstance): Promise<void> {
  // Get invoice calculation with 7.5% VAT
  app.get(
    '/api/v1/integrations/billing/invoice',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenant = requireTenant(request, reply);
      if (!tenant) return;
      const query = request.query as { planId?: PlanId; cycle?: 'MONTHLY' | 'ANNUAL' };
      const planId = query.planId || 'GROWTH';
      const cycle = query.cycle || 'MONTHLY';
      const { orgId } = tenant;

      try {
        const invoice = SubscriptionBillingEngine.calculateInvoice(orgId, planId, cycle);
        return reply.send(invoice);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    }
  );

  // List 24 CBN supported Nigerian banks for direct debit
  app.get(
    '/api/v1/integrations/billing/direct-debit/banks',
    async (_request: FastifyRequest, reply: FastifyReply) => {
      return reply.send({ banks: SUPPORTED_NIGERIAN_DIRECT_DEBIT_BANKS });
    }
  );

  // Initiate direct debit mandate
  app.post(
    '/api/v1/integrations/billing/direct-debit',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenant = requireTenant(request, reply);
      if (!tenant) return;
      const authUser = (request as any).authUser as { role?: string } | undefined;
      const role = String(authUser?.role || '').toUpperCase();
      if (!['OWNER', 'FINANCE_OFFICER', 'PLANEXI_SUPER_ADMIN', 'SUPER_ADMIN'].includes(role)) {
        return reply.status(403).send({
          error: 'Only workspace owners or finance officers can initiate direct-debit mandates.',
        });
      }
      const body = (request.body || {}) as { bankCode: string; accountNumber: string };
      const { orgId } = tenant;

      try {
        const mandate = SubscriptionBillingEngine.initiateDirectDebitMandate(
          orgId,
          body.bankCode,
          body.accountNumber
        );
        return reply.send({ success: true, mandate });
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    }
  );

  // Step 1: Suggest column mapping
  app.post(
    '/api/v1/integrations/import/map',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenant = requireTenant(request, reply);
      if (!tenant) return;
      const body = request.body as { rawHeaders: string[]; entityType: ImportEntityType };
      const sanitizedHeaders = (body.rawHeaders || []).map((h) => sanitizeCsvFormulaString(h));
      const mapping = DataImportEngine.suggestMapping(sanitizedHeaders, body.entityType);
      return reply.send({ mapping });
    }
  );

  // Step 2: Validate and preview import rows
  app.post(
    '/api/v1/integrations/import/preview',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenant = requireTenant(request, reply);
      if (!tenant) return;
      const body = request.body as {
        rows: Record<string, string>[];
        entityType: ImportEntityType;
      };
      const sanitizedRows = (body.rows || []).map((r) => sanitizeImportRecord(r));
      const preview = DataImportEngine.validateAndPreview(sanitizedRows, body.entityType);
      return reply.send(preview);
    }
  );

  // Step 3: Execute atomic batch import
  app.post(
    '/api/v1/integrations/import/execute',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const body = request.body as {
        entityType: ImportEntityType;
        validRecords: Record<string, unknown>[];
      };
      const tenant = requireTenant(request, reply);
      if (!tenant) return;
      const { orgId, userId } = tenant;
      const sanitizedRecords = (body.validRecords || []).map((r) => sanitizeImportRecord(r));

      const batch = DataImportEngine.executeBatchImport(
        orgId,
        body.entityType,
        sanitizedRecords,
        userId
      );
      return reply.send({ success: true, batch });
    }
  );

  // 24-hour Undo batch import
  app.post(
    '/api/v1/integrations/import/undo',
    async (request: FastifyRequest, reply: FastifyReply) => {
      const tenant = requireTenant(request, reply);
      if (!tenant) return;
      const body = request.body as { importBatchId: string };
      const { orgId } = tenant;

      try {
        const result = DataImportEngine.undoBatch(orgId, body.importBatchId);
        return reply.send(result);
      } catch (err: any) {
        return reply.status(400).send({ error: err.message });
      }
    }
  );
}
