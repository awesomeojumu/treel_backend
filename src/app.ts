import crypto from 'crypto';
import Fastify, { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import jwt from '@fastify/jwt';
import multipart from '@fastify/multipart';
import mongoose from 'mongoose';
import { registerPlatformRoutes } from '@/modules/platform/platform.routes';
import { registerUsersAndPermissionsRoutes } from '@/modules/users/users.routes';
import { registerWorkflowsRoutes } from '@/modules/workflows/workflows.routes';
import { registerPagesAndSearchRoutes } from '@/modules/pages/pages.routes';
import { registerIntegrationsRoutes } from '@/modules/integrations/integrations.routes';
import { registerSubscriptionAndImportRoutes } from '@/modules/integrations/subscriptionAndImport.routes';
import { registerBuildPhasesRoutes } from '@/modules/platform/phases.routes';
import { registerDeliveryControlsRoutes } from '@/modules/platform/deliveryControls.routes';
import { registerTestPlanRoutes } from '@/modules/platform/testPlan.routes';
import { registerTechnicalDecisionsRoutes } from '@/modules/platform/technicalDecisions.routes';
import { registerLiveDatabaseRoutes } from '@/modules/platform/liveDatabase.routes';
import { registerSystemStatesRoutes } from '@/modules/platform/systemStates.routes';
import { registerFieldRulesRoutes } from '@/modules/platform/fieldRules.routes';
import { registerTableRulesRoutes } from '@/modules/platform/tableRules.routes';
import { registerMultiTenantSecurityRoutes } from '@/modules/platform/multiTenantSecurity.routes';
import { registerFinancialArchitectureRoutes } from '@/modules/platform/financialArchitecture.routes';
import { registerAuditAndNotificationsRoutes } from '@/modules/platform/auditAndNotifications.routes';
import { registerMobileAndOfflineRoutes } from '@/modules/platform/mobileAndOfflineRules.routes';
import { registerPerformanceRoutes } from '@/modules/platform/performanceRules.routes';
import { registerSecurityAndPrivacyRoutes } from '@/modules/platform/securityAndPrivacyRules.routes';
import { registerAccessibilityAndLanguageRoutes } from '@/modules/platform/accessibilityAndLanguageRules.routes';
import { registerTestingQualityRoutes } from '@/modules/platform/testingQualityRules.routes';
import { registerAuthPageRoutes } from '@/modules/auth/authPage.routes';
import { registerSetupPageRoutes } from '@/modules/setup/setupPage.routes';
import { registerAccountPageRoutes } from '@/modules/account/accountPage.routes';
import { registerBillingPageRoutes } from '@/modules/billing/billingPage.routes';
import { registerMyDayPageRoutes } from '@/modules/myDay/myDayPage.routes';
import { registerTeamPageRoutes } from '@/modules/team/teamPage.routes';
import { registerHomePageRoutes } from '@/modules/home/homePage.routes';
import { registerInboxPageRoutes } from '@/modules/inbox/inboxPage.routes';
import { registerClientsPageRoutes } from '@/modules/clients/clientsPage.routes';
import { registerLeadsPageRoutes } from '@/modules/leads/leadsPage.routes';
import { registerQuotesInvoicesPageRoutes } from '@/modules/quotes/quotesInvoicesPage.routes';
import { registerBookingsPageRoutes } from '@/modules/bookings/bookingsPage.routes';
import { registerFinancePageRoutes } from '@/modules/finance/financePage.routes';
import { registerApprovalsPageRoutes } from '@/modules/approvals/approvalsPage.routes';
import { registerSuppliersPageRoutes } from '@/modules/suppliers/suppliersPage.routes';
import { registerTicketsVisasPageRoutes } from '@/modules/ticketsVisas/ticketsVisasPage.routes';
import { registerTasksQueriesPageRoutes } from '@/modules/tasksQueries/tasksQueriesPage.routes';
import { registerPerformancePageRoutes } from '@/modules/performance/performancePage.routes';
import { registerGroupTravelPageRoutes } from '@/modules/groupTravel/groupTravelPage.routes';
import { registerEventsPageRoutes } from '@/modules/events/eventsPage.routes';
import { registerDocumentsPageRoutes } from '@/modules/documents/documentsPage.routes';
import { registerWorkspaceSettingsRoutes } from '@/modules/settings/workspaceSettings.routes';
import { registerReportsPageRoutes } from '@/modules/reports/reportsPage.routes';
import { registerDataAuditRoutes } from '@/modules/dataAudit/dataAudit.routes';
import { LeadModel, OrganizationModel, UserModel, UserSessionModel } from '@/models';

export interface AuthUserClaims {
  userId?: string;
  email?: string;
  organizationId?: string;
  role?: string;
  sessionId?: string;
  scope?: 'READ_ONLY' | 'READ_WRITE';
  impersonationId?: string;
  tokenSource?: 'jwt' | 'session';
}

interface DemoRequestRecord {
  referenceId: string;
  name: string;
  agencyName: string;
  phone: string;
  email: string;
  staffSize: string;
  plan: string;
  preferredTime: string;
  createdAt: string;
}

interface ImpersonationAuditRecord {
  impersonationId: string;
  ticketId: string;
  targetTenant: string;
  reason: string;
  scope: 'READ_ONLY' | 'READ_WRITE';
  actorEmail: string;
  issuedAt: string;
  expiresAt: string;
  durationMinutes: number;
  active: boolean;
}

interface PlatformAnnouncementRecord {
  announcementId: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  targetSegment: string;
  message: string;
  publishedBy: string;
  publishedAt: string;
}

const inMemoryDemoRequests: DemoRequestRecord[] = [];
const inMemoryImpersonationAudits: ImpersonationAuditRecord[] = [];
const inMemoryPlatformAnnouncements: PlatformAnnouncementRecord[] = [
  {
    announcementId: 'ANN-2026-001',
    severity: 'INFO',
    targetSegment: 'ALL_TENANTS',
    message: 'Scheduled Amadeus GDS maintenance window Sunday 02:00 - 03:00 WAT.',
    publishedBy: 'sre@planexi.com',
    publishedAt: new Date().toISOString(),
  },
];

const requestTelemetry = {
  totalRequests: 0,
  errorRequests: 0,
  tenantOverridesEnforced: 0,
  superAdminRequestsBlocked: 0,
  lastRequestAt: new Date().toISOString(),
};

function parseCookieHeader(cookieHeader?: string): Record<string, string> {
  if (!cookieHeader) return {};
  const out: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function extractTokenClaims(app: FastifyInstance, rawToken: string): AuthUserClaims | null {
  if (!rawToken) return null;
  try {
    const decoded = app.jwt.verify<Record<string, any>>(rawToken);
    if (decoded && typeof decoded === 'object') {
      return {
        userId: decoded.userId || decoded.sub,
        email: decoded.email,
        organizationId: decoded.organizationId || decoded.orgId,
        role: decoded.role || decoded.roleKey,
        sessionId: typeof decoded.sessionId === 'string' ? decoded.sessionId : undefined,
        scope:
          decoded.scope === 'READ_ONLY' || decoded.scope === 'READ_WRITE'
            ? decoded.scope
            : undefined,
        impersonationId:
          typeof decoded.impersonationId === 'string' ? decoded.impersonationId : undefined,
        tokenSource: 'jwt',
      };
    }
  } catch {
    return null;
  }

  return null;
}

export async function buildApp(): Promise<FastifyInstance> {
  const enableLogger = process.env.NODE_ENV !== 'test';
  const app = Fastify({
    logger: enableLogger
      ? {
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers.cookie',
              '*.password',
              '*.newPassword',
              '*.currentPassword',
              '*.token',
              '*.sessionToken',
              '*.totpSecret',
              '*.recoveryCodes',
              '*.passportNumber',
              '*.bvn',
              '*.nin',
            ],
            censor: '[REDACTED]',
          },
        }
      : false,
    trustProxy: (() => {
      const hops = Number(process.env.TRUST_PROXY_HOPS || 0);
      if (!Number.isInteger(hops) || hops <= 0) return false;
      return (_address: string, hop: number) => hop < hops;
    })(),
    ajv: {
      customOptions: {
        allErrors: false, // Section 8: Ajv allErrors off for untrusted input
        removeAdditional: false,
      },
    },
  });

  await app.register(helmet);

  const allowedOrigins = new Set<string>([
    ...(process.env.NODE_ENV !== 'production'
      ? ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://localhost:4000']
      : []),
    ...(process.env.CORS_ORIGINS
      ? process.env.CORS_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
      : []),
  ]);

  await app.register(cors, {
    origin: (origin, cb) => {
      if (!origin || allowedOrigins.has(origin)) {
        cb(null, true);
        return;
      }
      cb(null, false);
    },
    credentials: true,
  });

  await app.register(rateLimit, {
    global: true,
    max: Number(process.env.RATE_LIMIT_MAX || 300),
    timeWindow: '1 minute',
  });

  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret || jwtSecret === 'dev-only-travelreel-jwt-secret' || jwtSecret.length < 16) {
    throw new Error('JWT_SECRET environment variable is required');
  }

  await app.register(jwt, {
    secret: jwtSecret,
  });

  await app.register(multipart, {
    limits: {
      fileSize: 20 * 1024 * 1024,
      files: 5,
    },
  });

  app.setErrorHandler((error: any, request: FastifyRequest, reply: FastifyReply) => {
    requestTelemetry.errorRequests += 1;
    request.log.error({ err: error, requestId: request.id }, 'Unhandled request error');
    const statusCode =
      typeof error?.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 600
        ? error.statusCode
        : 500;
    const isProd = process.env.NODE_ENV === 'production';
    const message =
      statusCode >= 500 && isProd
        ? 'An unexpected internal server error occurred.'
        : error?.message || 'Request failed';

    return reply.status(statusCode).send({
      success: false,
      statusCode,
      error: error?.name || (statusCode >= 500 ? 'InternalServerError' : 'BadRequest'),
      message,
      requestId: request.id,
    });
  });

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    requestTelemetry.totalRequests += 1;
    requestTelemetry.lastRequestAt = new Date().toISOString();

    const authHeader = request.headers.authorization;
    const bearerToken =
      authHeader && authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const cookies = parseCookieHeader(request.headers.cookie);
    const cookieToken = cookies.travelreel_token || '';
    const rawToken = bearerToken || cookieToken;

    if (rawToken) {
      const claims = extractTokenClaims(app, rawToken);
      let acceptClaims = false;
      if (claims?.sessionId) {
        if (mongoose.connection.readyState === 1) {
          const session = await UserSessionModel.findOne({ sessionId: claims.sessionId })
            .select('revoked')
            .lean();
          acceptClaims = Boolean(session && session.revoked !== true);
        }
      } else if (claims) {
        acceptClaims = true;
      }
      if (acceptClaims && claims) {
        (request as any).authUser = claims;
      }
    }

    const authUser = (request as any).authUser as AuthUserClaims | undefined;
    if (!authUser) {
      delete request.headers['x-organization-id'];
      delete request.headers['x-user-id'];
      delete request.headers['x-user-role'];
      delete request.headers['x-user-email'];
    } else if (authUser.organizationId) {
      const headerOrg = request.headers['x-organization-id'];
      if (headerOrg && headerOrg !== authUser.organizationId) {
        requestTelemetry.tenantOverridesEnforced += 1;
      }
      request.headers['x-organization-id'] = authUser.organizationId;
      if (authUser.userId) request.headers['x-user-id'] = authUser.userId;
      else delete request.headers['x-user-id'];
      if (authUser.role) request.headers['x-user-role'] = authUser.role;
      else delete request.headers['x-user-role'];
      if (authUser.email) request.headers['x-user-email'] = authUser.email;
      else delete request.headers['x-user-email'];
    } else {
      delete request.headers['x-organization-id'];
      delete request.headers['x-user-email'];
      if (authUser.userId) request.headers['x-user-id'] = authUser.userId;
      else delete request.headers['x-user-id'];
      if (authUser.role) request.headers['x-user-role'] = authUser.role;
      else delete request.headers['x-user-role'];
    }

    if (authUser?.scope === 'READ_ONLY' && request.method !== 'GET' && request.method !== 'HEAD') {
      return reply.status(403).send({
        success: false,
        statusCode: 403,
        error: 'Forbidden',
        message: 'Read-only impersonation tokens cannot modify data.',
        requestId: request.id,
      });
    }

    const urlPath = request.url.split('?')[0];
    if (urlPath.startsWith('/api/v1/super-admin/') || urlPath === '/api/v1/health/telemetry') {
      if (mongoose.connection.readyState !== 1 || !authUser?.userId || authUser.impersonationId) {
        return reply.status(403).send({
          success: false,
          statusCode: 403,
          error: 'Forbidden',
          message: 'A database-backed SUPER_ADMIN user is required.',
          requestId: request.id,
        });
      }
      const dbUser = await UserModel.findOne({ userId: authUser.userId }).select('roleKey email').lean();
      const verifiedRole = String(dbUser?.roleKey || '').toUpperCase();
      const isAuthorized =
        verifiedRole === 'PLANEXI_SUPER_ADMIN' || verifiedRole === 'SUPER_ADMIN';
      if (isAuthorized && dbUser?.email) {
        authUser.email = dbUser.email;
        authUser.role = dbUser.roleKey;
      }

      if (!isAuthorized) {
        requestTelemetry.superAdminRequestsBlocked += 1;
        return reply.status(403).send({
          success: false,
          statusCode: 403,
          error: 'Forbidden',
          message: 'Verified SUPER_ADMIN JWT role is required to access platform admin endpoints.',
          requestId: request.id,
        });
      }
    }
  });

  const getHealthTelemetryPayload = () => {
    const readyState = mongoose.connection.readyState;
    const dbMode = readyState === 1 ? 'connected' : 'degraded_in_memory';
    const mem = process.memoryUsage();
    return {
      status: 'ok',
      service: 'travelreel_backend',
      version: '1.0.0',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      database: {
        mode: dbMode,
        readyState,
        name: mongoose.connection.name || 'Treel',
      },
      memory: {
        rssBytes: mem.rss,
        heapTotalBytes: mem.heapTotal,
        heapUsedBytes: mem.heapUsed,
        rssMb: Math.round((mem.rss / (1024 * 1024)) * 100) / 100,
        heapUsedMb: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
      },
      telemetry: {
        ...requestTelemetry,
      },
      tenantIsolationEnforcer: {
        active: true,
        headerSpoofingProtection: 'ENFORCED',
        superAdminGuard: 'ENFORCED',
        overridesCount: requestTelemetry.tenantOverridesEnforced,
      },
    };
  };

  app.get('/', async () => ({
    status: 'ok',
    service: 'travelreel_backend',
    version: '1.0.0',
    timestamp: new Date().toISOString(),
  }));

  app.get('/health', async () => {
    const readyState = mongoose.connection.readyState;
    const dbMode = readyState === 1 ? 'connected' : 'degraded_in_memory';
    return {
      status: 'ok',
      service: 'travelreel_backend',
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
      database: {
        mode: dbMode,
        readyState,
      },
    };
  });

  app.get('/ready', async (_request, reply) => {
    const payload = getHealthTelemetryPayload();
    if (mongoose.connection.readyState !== 1) {
      return reply.status(503).send({
        ready: false,
        mode: payload.database.mode,
        status: 'degraded',
        timestamp: payload.timestamp,
      });
    }
    return reply.status(200).send({
      ready: true,
      mode: payload.database.mode,
      timestamp: payload.timestamp,
    });
  });

  app.get('/api/v1/health/telemetry', async () => getHealthTelemetryPayload());

  // Public marketing lead intake endpoint
  app.post('/api/v1/public/book-demo', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body || {}) as {
      name?: string;
      agencyName?: string;
      phone?: string;
      email?: string;
      staffSize?: string;
      plan?: string;
      preferredTime?: string;
      preferredSlot?: string;
    };

    const name = (body.name || '').trim();
    const agencyName = (body.agencyName || 'Prospective Agency').trim();
    const phone = (body.phone || '').trim();
    const email = (body.email || '').trim().toLowerCase();
    const staffSize = (body.staffSize || '3-10').trim();
    const plan = (body.plan || 'Growth').trim();
    const preferredTime = (body.preferredTime || body.preferredSlot || 'Next available slot').trim();

    const phoneDigits = phone.replace(/\D/g, '');
    if (!name || name.length < 2) {
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'ValidationError',
        message: 'A valid contact full name is required.',
      });
    }
    if (!phone || phoneDigits.length < 7) {
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'ValidationError',
        message: 'A valid WhatsApp or phone number is required.',
      });
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'ValidationError',
        message: 'A valid email address is required.',
      });
    }
    if (inMemoryDemoRequests.length >= 500) {
      return reply.status(429).send({
        success: false,
        statusCode: 429,
        error: 'TooManyRequests',
        message: 'Demo request intake is full. Try again later.',
      });
    }

    const referenceId = `DEMO-${Date.now().toString(36).toUpperCase()}-${Math.random()
      .toString(36)
      .substring(2, 6)
      .toUpperCase()}`;

    const record: DemoRequestRecord = {
      referenceId,
      name,
      agencyName,
      phone,
      email,
      staffSize,
      plan,
      preferredTime,
      createdAt: new Date().toISOString(),
    };
    inMemoryDemoRequests.unshift(record);
    if (inMemoryDemoRequests.length > 500) {
      inMemoryDemoRequests.length = 500;
    }

    if (mongoose.connection.readyState === 1) {
      try {
        await LeadModel.create({
          leadId: referenceId,
          organizationId: 'org_planexi_marketing',
          clientId: `CL-DEMO-${Date.now().toString().slice(-4)}`,
          clientName: `${name} (${agencyName})`,
          phone,
          email,
          requestSummary: `Book Demo Request - Plan: ${plan}, Staff: ${staffSize}, Preferred Time: ${preferredTime}`,
          serviceType: 'saas_demo',
          destination: 'Planexi Onboarding',
          source: 'Marketing Book Demo',
          stage: 'new',
          ownerName: 'Planexi Growth Team',
          ownerUserId: 'usr_planexi_growth',
          valueKobo: 8500000,
          followUpLabel: 'Within 2 hours',
        });
      } catch (err: any) {
        request.log.warn({ err }, 'Could not persist demo request to MongoDB LeadModel, stored in memory');
      }
    }

    return reply.status(201).send({
      success: true,
      referenceId,
      record,
      message: 'Demo request received. Our Lagos onboarding specialist will contact you on WhatsApp within 2 hours.',
    });
  });

  // Super Admin Operational Endpoints
  app.get('/api/v1/super-admin/overview', async () => {
    let dbOrganizations: any[] = [];
    if (mongoose.connection.readyState === 1) {
      try {
        dbOrganizations = await OrganizationModel.find({}).lean();
      } catch {
        dbOrganizations = [];
      }
    }

    const baselineTenants = [
      {
        organizationId: 'org_skyline_lagos',
        name: 'Skyline Travels & Tours Ltd',
        plan: 'Growth',
        status: 'ACTIVE',
        seatsUsed: 18,
        seatsLimit: 25,
        branch: 'Ikeja, Lagos',
        mrrKobo: 8500000,
      },
      {
        organizationId: 'org_flyboku_vi',
        name: 'FlyBoku Executive Travel',
        plan: 'Enterprise',
        status: 'ACTIVE',
        seatsUsed: 42,
        seatsLimit: 50,
        branch: 'Victoria Island, Lagos',
        mrrKobo: 22000000,
      },
      {
        organizationId: 'org_sahara_abuja',
        name: 'Sahara Wings Aviation Services',
        plan: 'Growth',
        status: 'ACTIVE',
        seatsUsed: 11,
        seatsLimit: 25,
        branch: 'Wuse II, Abuja',
        mrrKobo: 8500000,
      },
    ];

    const mergedTenants = [
      ...baselineTenants,
      ...dbOrganizations
        .filter((o) => !baselineTenants.some((b) => b.organizationId === o.organizationId))
        .map((o) => ({
          organizationId: o.organizationId,
          name: o.name,
          plan: 'Growth',
          status: 'ACTIVE',
          seatsUsed: 3,
          seatsLimit: 25,
          branch: o.branch || 'Lagos, Nigeria',
          mrrKobo: 8500000,
        })),
    ];

    return {
      success: true,
      tenantsCount: mergedTenants.length,
      tenants: mergedTenants,
      activeImpersonations: inMemoryImpersonationAudits.filter(
        (a) => a.active && new Date(a.expiresAt).getTime() > Date.now()
      ),
      impersonationHistory: inMemoryImpersonationAudits.slice(0, 25),
      announcements: inMemoryPlatformAnnouncements.slice(0, 25),
      demoLeadsCount: inMemoryDemoRequests.length,
      demoLeads: inMemoryDemoRequests.slice(0, 20),
      health: getHealthTelemetryPayload(),
    };
  });

  app.post('/api/v1/super-admin/impersonate', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body || {}) as {
      ticketId?: string;
      targetTenant?: string;
      tenantId?: string;
      reason?: string;
      scope?: 'READ_ONLY' | 'READ_WRITE' | 'WRITE';
      actorEmail?: string;
    };

    const ticketId = (body.ticketId || '').trim();
    const targetTenant = (body.targetTenant || body.tenantId || '').trim();
    const reason = (body.reason || '').trim();
    const scope =
      body.scope === 'READ_WRITE' || body.scope === 'WRITE' ? 'READ_WRITE' : 'READ_ONLY';

    if (!ticketId || !targetTenant) {
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'ValidationError',
        message: 'Both ticketId and targetTenant are required for break-glass impersonation.',
      });
    }

    if (reason.length < 10) {
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'ValidationError',
        message: 'Impersonation reason must be at least 10 characters long for audit compliance.',
      });
    }

    const actor = (request as any).authUser as AuthUserClaims | undefined;
    if (!actor?.email || !actor.userId || !actor.role) {
      return reply.status(401).send({
        success: false,
        statusCode: 401,
        error: 'Unauthorized',
        message: 'A verified super-admin email is required before a break-glass token can be issued.',
      });
    }

    const issuedAt = new Date();
    const expiresAt = new Date(issuedAt.getTime() + 60 * 60 * 1000); // 60-minute scoped audit record
    const record: ImpersonationAuditRecord = {
      impersonationId: `IMP-${Date.now().toString(36).toUpperCase()}`,
      ticketId,
      targetTenant,
      reason,
      scope,
      actorEmail: actor.email,
      issuedAt: issuedAt.toISOString(),
      expiresAt: expiresAt.toISOString(),
      durationMinutes: 60,
      active: true,
    };

    inMemoryImpersonationAudits.unshift(record);
    if (inMemoryImpersonationAudits.length > 500) {
      inMemoryImpersonationAudits.length = 500;
    }

    const sessionId = crypto.randomBytes(16).toString('hex');
    const sessionToken = await (reply.server as FastifyInstance).jwt.sign(
      {
        userId: actor.userId,
        email: actor.email,
        role: actor.role,
        organizationId: targetTenant,
        sessionId,
        scope,
        impersonationId: record.impersonationId,
      },
      { expiresIn: '1h' }
    );
    if (mongoose.connection.readyState === 1) {
      await UserSessionModel.create({
        sessionId,
        userId: actor.userId,
        organizationId: targetTenant,
        device: 'Break-glass',
        iconType: 'laptop',
        ip: request.ip || 'unknown',
        userAgent: String(request.headers['user-agent'] || ''),
        revoked: false,
      });
    }

    return reply.status(201).send({
      success: true,
      auditRecord: record,
      sessionToken,
      message: `Scoped ${scope} token issued for ${targetTenant}. It expires in 60 minutes.`,
    });
  });

  app.post('/api/v1/super-admin/announcements', async (request: FastifyRequest, reply: FastifyReply) => {
    const body = (request.body || {}) as {
      severity?: 'INFO' | 'WARNING' | 'CRITICAL';
      targetSegment?: string;
      message?: string;
      publishedBy?: string;
    };

    const validSeverities = ['INFO', 'WARNING', 'CRITICAL'];
    const severity = (body.severity || '').toUpperCase() as 'INFO' | 'WARNING' | 'CRITICAL';
    const targetSegment = (body.targetSegment || '').trim();
    const message = (body.message || '').trim();

    if (!validSeverities.includes(severity)) {
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'ValidationError',
        message: 'severity must be one of INFO, WARNING, or CRITICAL.',
      });
    }
    if (!targetSegment || !message) {
      return reply.status(400).send({
        success: false,
        statusCode: 400,
        error: 'ValidationError',
        message: 'Both targetSegment and message are required.',
      });
    }

    const announcement: PlatformAnnouncementRecord = {
      announcementId: `ANN-${Date.now().toString(36).toUpperCase()}`,
      severity,
      targetSegment,
      message,
      publishedBy: (request as any).authUser?.email || 'superadmin@planexi.com',
      publishedAt: new Date().toISOString(),
    };

    inMemoryPlatformAnnouncements.unshift(announcement);
    if (inMemoryPlatformAnnouncements.length > 500) {
      inMemoryPlatformAnnouncements.length = 500;
    }

    return reply.status(201).send({
      success: true,
      announcement,
      message: 'Platform announcement broadcast queued and published.',
    });
  });

  await registerPlatformRoutes(app);
  await registerUsersAndPermissionsRoutes(app);
  await registerWorkflowsRoutes(app);
  await registerPagesAndSearchRoutes(app);
  await registerIntegrationsRoutes(app);
  await registerSubscriptionAndImportRoutes(app);
  await registerBuildPhasesRoutes(app);
  await registerDeliveryControlsRoutes(app);
  await registerTestPlanRoutes(app);
  await registerTechnicalDecisionsRoutes(app);
  await registerLiveDatabaseRoutes(app);
  await registerSystemStatesRoutes(app);
  await registerFieldRulesRoutes(app);
  await registerTableRulesRoutes(app);
  await registerMultiTenantSecurityRoutes(app);
  await registerFinancialArchitectureRoutes(app);
  await registerAuditAndNotificationsRoutes(app);
  await registerMobileAndOfflineRoutes(app);
  await registerPerformanceRoutes(app);
  await registerSecurityAndPrivacyRoutes(app);
  await registerAccessibilityAndLanguageRoutes(app);
  await registerTestingQualityRoutes(app);
  await registerAuthPageRoutes(app);
  await registerSetupPageRoutes(app);
  await registerAccountPageRoutes(app);
  await registerBillingPageRoutes(app);
  await registerMyDayPageRoutes(app);
  await registerTeamPageRoutes(app);
  await registerHomePageRoutes(app);
  await registerInboxPageRoutes(app);
  await registerClientsPageRoutes(app);
  await registerLeadsPageRoutes(app);
  await registerQuotesInvoicesPageRoutes(app);
  await registerBookingsPageRoutes(app);
  await registerFinancePageRoutes(app);
  await app.register(registerApprovalsPageRoutes);
  await app.register(registerSuppliersPageRoutes);
  await app.register(registerTicketsVisasPageRoutes);
  await app.register(registerTasksQueriesPageRoutes);
  await app.register(registerPerformancePageRoutes);
  await app.register(registerGroupTravelPageRoutes);
  await app.register(registerEventsPageRoutes);
  await registerDocumentsPageRoutes(app);
  await registerWorkspaceSettingsRoutes(app);
  await registerReportsPageRoutes(app);
  await registerDataAuditRoutes(app);

  return app;
}
