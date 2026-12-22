import crypto from 'crypto';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  listTeamPageRules,
  resolveLiveAttendanceState,
  validateStaffInvite,
  validateLeaveRequest,
  listNigerianHolidays,
} from '@/core/team/teamPageRules';
import { TransactionalEmailService } from '@/core/integrations/channels';
import { saveStaffInvite } from '@/modules/auth/staffInvites';

export async function registerTeamPageRoutes(app: FastifyInstance) {
  // 1. List all 12 Page 18 Team Rules
  app.get('/api/v1/team/rules', async () => {
    const rules = listTeamPageRules();
    return {
      totalRules: rules.length,
      allCompliant: rules.every((r) => r.isCompliant),
      rules,
    };
  });

  // 2. Live Grid State (Refreshes every 30s)
  app.get<{ Querystring: { branchId?: string; roleKey?: string } }>('/api/v1/team/live-grid', async (req) => {
    const { branchId, roleKey } = req.query;

    const mockTeamGrid = [
      {
        userId: 'usr_adaeze',
        name: 'Adaeze Okafor',
        initials: 'AO',
        roleKey: 'OWNER',
        roleLabel: 'Owner',
        branchId: 'branch_ikeja',
        branchName: 'Ikeja Head Office',
        liveStatus: 'CLOCKED_IN',
        clockInTime: '08:02',
        clockInDate: '2026-11-02',
        lastActive: 'Just now',
        salesMonthKobo: 4_180_000_00,
        bookingsCount: 4,
      },
      {
        userId: 'usr_tunde',
        name: 'Tunde Bakare',
        initials: 'TB',
        roleKey: 'OPERATIONS_MANAGER',
        roleLabel: 'Operations Manager',
        branchId: 'branch_ikeja',
        branchName: 'Ikeja Head Office',
        liveStatus: 'CLOCKED_IN',
        clockInTime: '08:15',
        clockInDate: '2026-11-02',
        lastActive: '3 mins ago',
        salesMonthKobo: 2_450_000_00,
        bookingsCount: 3,
      },
      {
        userId: 'usr_bisi',
        name: 'Bisi Adeyemi',
        initials: 'BA',
        roleKey: 'SALES_AGENT',
        roleLabel: 'Sales Agent',
        branchId: 'branch_ikeja',
        branchName: 'Ikeja Head Office',
        liveStatus: 'LATE',
        clockInTime: '08:35',
        clockInDate: '2026-11-02',
        lastActive: '12 mins ago',
        salesMonthKobo: 850_000_00,
        bookingsCount: 2,
      },
      {
        userId: 'usr_chinedu',
        name: 'Chinedu Okeke',
        initials: 'CO',
        roleKey: 'TICKETING_VISA_OFFICER',
        roleLabel: 'Ticketing & Visa Officer',
        branchId: 'branch_abuja',
        branchName: 'Abuja Branch',
        liveStatus: 'ON_LEAVE',
        leaveType: 'Annual Leave',
        lastActive: '30 Oct 2026',
        salesMonthKobo: 1_200_000_00,
        bookingsCount: 5,
      },
      {
        userId: 'usr_folake',
        name: 'Folake Adeleke',
        initials: 'FA',
        roleKey: 'FINANCE_OFFICER',
        roleLabel: 'Finance Officer',
        branchId: 'branch_ikeja',
        branchName: 'Ikeja Head Office',
        liveStatus: 'NOT_IN',
        lastActive: 'Friday 17:00',
        salesMonthKobo: 0,
        bookingsCount: 0,
      },
    ];

    // Filter by branch for Branch Managers
    let filtered = mockTeamGrid;
    if (branchId && roleKey !== 'OWNER') {
      filtered = filtered.filter((s) => s.branchId === branchId);
    }

    return {
      timestamp: new Date().toISOString(),
      refreshIntervalSeconds: 30,
      totalStaff: filtered.length,
      staff: filtered,
    };
  });

  // 3. Invite Staff with Seat Capacity Verification
  app.post<{
    Body: {
      email: string;
      fullName: string;
      roleKey: string;
      branchId: string;
    };
  }>('/api/v1/team/invite', async (req: FastifyRequest, reply: FastifyReply) => {
    const authUser = (req as any).authUser as
      | { organizationId?: string; userId?: string; email?: string; role?: string }
      | undefined;
    if (!authUser?.organizationId || !authUser.userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const inviterRole = String(authUser.role || '').toUpperCase();
    if (!['OWNER', 'OPERATIONS_MANAGER', 'PLANEXI_SUPER_ADMIN', 'SUPER_ADMIN'].includes(inviterRole)) {
      return reply.status(403).send({
        success: false,
        message: 'Only workspace owners or operations managers can invite staff.',
      });
    }
    const { email, fullName, roleKey, branchId } = (req.body || {}) as {
      email?: string;
      fullName?: string;
      roleKey?: string;
      branchId?: string;
    };
    if (!email || !fullName || !roleKey) {
      return reply.status(400).send({ success: false, message: 'email, fullName, and roleKey are required.' });
    }
    const ALLOWED_INVITE_ROLES = new Set([
      'OPERATIONS_MANAGER',
      'SALES_AGENT',
      'FINANCE_OFFICER',
      'TICKETING_VISA_OFFICER',
      'ACCOUNTANT',
      'FIELD_STAFF',
    ]);
    if (!ALLOWED_INVITE_ROLES.has(roleKey.toUpperCase())) {
      return reply.status(400).send({
        success: false,
        message: 'Invalid or disallowed invite roleKey.',
      });
    }

    const seatCheck = validateStaffInvite({
      currentActiveStaffCount: 18,
      currentPendingInvitesCount: 2,
      totalSeatsAllowed: 28,
      inviteeEmail: email,
    });

    if (!seatCheck.allowed) {
      return reply.status(403).send({
        error: 'SEAT_LIMIT_REACHED',
        message: seatCheck.message,
        upgradeUrl: '/settings/billing',
      });
    }

    const token = crypto.randomBytes(24).toString('hex');
    const appOrigin = process.env.APP_ORIGIN || 'http://localhost:3000';
    const inviteUrl = `${appOrigin}/auth/accept-invite?token=${token}`;
    saveStaffInvite({
      token,
      email,
      fullName,
      roleKey,
      organizationId: authUser.organizationId,
      branchId: branchId || '',
      agencyName: 'Agency Workspace',
      inviterName: authUser.email || 'Workspace Owner',
      expiresAt: Date.now() + 72 * 60 * 60 * 1000,
      redeemed: false,
      revoked: false,
      maxSeats: 28,
    });
    const mailed = await TransactionalEmailService.send({
      ...TransactionalEmailService.formatInviteEmail('Agency Workspace', inviteUrl),
      to: email,
    });
    if (!mailed.success && process.env.NODE_ENV === 'production') {
      return reply.status(503).send({
        success: false,
        message: 'The invitation was not emailed.',
      });
    }
    return {
      success: true,
      emailSent: mailed.success,
      ...(mailed.success || process.env.NODE_ENV === 'production' ? {} : { devInviteToken: token }),
      email,
      fullName,
      roleKey,
      branchId,
      expiresInHours: 72,
      message: mailed.success
        ? `Invitation email sent to ${email}. Token valid for 72 hours.`
        : 'Mailer is not configured. Use the development invite token on this machine only.',
      seatsRemaining: seatCheck.seatsRemaining,
    };
  });

  // 4. Validate Leave Request
  app.post<{
    Body: {
      staffId: string;
      startDateIso: string;
      endDateIso: string;
      requestedDays: number;
      availableBalanceDays: number;
      existingLeaves?: any[];
    };
  }>('/api/v1/team/leave/request', async (req, reply) => {
    const body = req.body;
    const result = validateLeaveRequest({
      staffId: body.staffId,
      startDateIso: body.startDateIso,
      endDateIso: body.endDateIso,
      requestedDays: body.requestedDays,
      availableBalanceDays: body.availableBalanceDays,
      existingLeaves: body.existingLeaves || [],
    });

    if (!result.valid) {
      return reply.status(400).send(result);
    }
    return result;
  });

  // 5. Nigerian Gazetted Holidays
  app.get('/api/v1/team/holidays', async () => {
    return {
      country: 'Nigeria',
      holidays: listNigerianHolidays(),
    };
  });
}
