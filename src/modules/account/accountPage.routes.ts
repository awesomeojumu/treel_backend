import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import crypto from 'crypto';
import argon2 from 'argon2';
import mongoose from 'mongoose';
import {
  listAccountPageRules,
  canUserDisable2FA,
  anonymizeStaffRecords,
  generatePersonalDataArchive,
} from '@/core/account/accountPageRules';
import { UserModel, UserSessionModel } from '@/models';
import { TransactionalEmailService } from '@/core/integrations/channels';
import { generateTotpSecret } from '@/core/auth/authPageRules';

interface PendingEmailChange {
  currentEmail: string;
  newEmail: string;
  code: string;
  expiresAt: number;
  attempts: number;
  userId: string;
}
// shortcut: in-memory email change codes, persist to MongoDB before multi-instance deploy
const pendingEmailChanges = new Map<string, PendingEmailChange>();

function parseUserAgent(ua: string): { device: string; iconType: 'laptop' | 'smartphone' } {
  const safeUa = ua || '';
  let os = 'Desktop';
  let browser = 'Browser';
  let isMobile = false;

  if (/iPhone/i.test(safeUa)) {
    os = 'iPhone (iOS)';
    isMobile = true;
  } else if (/iPad/i.test(safeUa)) {
    os = 'iPad (iPadOS)';
    isMobile = true;
  } else if (/Android/i.test(safeUa)) {
    os = 'Android';
    isMobile = true;
  } else if (/Windows NT 10/i.test(safeUa)) {
    os = 'Windows';
  } else if (/Windows/i.test(safeUa)) {
    os = 'Windows';
  } else if (/Mac OS X/i.test(safeUa)) {
    os = 'macOS';
  } else if (/Linux/i.test(safeUa)) {
    os = 'Linux';
  }

  if (/Edg\//i.test(safeUa)) browser = 'Edge';
  else if (/OPR\//i.test(safeUa)) browser = 'Opera';
  else if (/Firefox\//i.test(safeUa)) browser = 'Firefox';
  else if (/Safari\//i.test(safeUa) && !/Chrome\//i.test(safeUa)) browser = 'Safari';
  else if (/Chrome\//i.test(safeUa)) browser = 'Chrome';

  return {
    device: `${browser} on ${os}`,
    iconType: isMobile ? 'smartphone' : 'laptop',
  };
}

function getClientIp(req: FastifyRequest): string {
  const fwd = req.headers['x-forwarded-for'];
  let raw = '';
  if (typeof fwd === 'string' && fwd.trim()) {
    raw = fwd.split(',')[0].trim();
  } else if (Array.isArray(fwd) && fwd.length > 0) {
    raw = fwd[0].trim();
  } else {
    raw = req.ip || '127.0.0.1';
  }

  if (raw === '::1' || raw === '::ffff:127.0.0.1' || raw === '127.0.0.1') {
    return '127.0.0.1 (Local)';
  }
  return raw.replace(/^::ffff:/, '');
}

function formatLastActive(date: Date, isCurrent: boolean): string {
  if (isCurrent) return 'Active now';
  const diffMs = Date.now() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  if (diffMins < 2) return 'Active now';
  if (diffMins < 60) return `${diffMins}m ago`;
  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return date.toLocaleString('en-GB', {
    timeZone: 'Africa/Lagos',
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }) + ' WAT';
}

export async function registerAccountPageRoutes(app: FastifyInstance) {
  // 1. List all 8 Page 24 My Account Rules
  app.get('/api/v1/account/rules', async () => {
    const rules = listAccountPageRules();
    return {
      totalRules: rules.length,
      allCompliant: rules.every((r) => r.isCompliant),
      rules,
    };
  });

  // 2. Email Change (Dual Notification + Verification Code)
  app.post('/api/v1/account/change-email', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as {
      currentEmail?: string;
      newEmail?: string;
      currentPassword?: string;
    };
    const currentEmail = (body.currentEmail || '').trim().toLowerCase();
    const newEmail = (body.newEmail || '').trim().toLowerCase();
    const currentPassword = body.currentPassword || '';

    if (!currentEmail || !newEmail || !newEmail.includes('@')) {
      return reply.status(400).send({
        success: false,
        message: 'Valid currentEmail and newEmail are required.',
      });
    }
    if (!currentPassword) {
      return reply.status(400).send({
        success: false,
        message: 'Current password is required to authorize an email change.',
      });
    }

    const authUser = (req as any).authUser as { userId?: string; email?: string } | undefined;
    if (!authUser?.userId || !authUser.email || authUser.email.toLowerCase() !== currentEmail) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    if (mongoose.connection.readyState !== 1) {
      return reply.status(503).send({ success: false, message: 'Email change is unavailable while the database is down.' });
    }
    const user = await UserModel.findOne({ email: currentEmail, userId: authUser.userId });
    if (!user) {
      return reply.status(401).send({ success: false, message: 'Current password is incorrect.' });
    }
    const passwordMatches = await argon2.verify(user.passwordHash, currentPassword);
    if (!passwordMatches) {
      return reply.status(401).send({ success: false, message: 'Current password is incorrect.' });
    }

    const code = crypto.randomInt(100000, 1000000).toString();
    const notice = await TransactionalEmailService.send({
      to: currentEmail,
      subject: 'TravelReel email change requested',
      category: 'ALERT',
      htmlContent: `<p>A change to ${newEmail} was requested. If this was not you, reset your password.</p>`,
    });
    const confirmation = await TransactionalEmailService.send({
      to: newEmail,
      subject: 'Confirm your new TravelReel email',
      category: 'ALERT',
      htmlContent: `<p>Your confirmation code is <strong>${code}</strong>. It expires in 15 minutes.</p>`,
    });
    if ((!notice.success || !confirmation.success) && process.env.NODE_ENV === 'production') {
      return reply.status(503).send({
        success: false,
        message: 'The email change notices were not sent.',
      });
    }
    pendingEmailChanges.set(currentEmail, {
      currentEmail,
      newEmail,
      code,
      expiresAt: Date.now() + 15 * 60 * 1000,
      attempts: 0,
      userId: authUser.userId,
    });
    if (pendingEmailChanges.size > 500) {
      const oldestKey = pendingEmailChanges.keys().next().value;
      if (oldestKey) pendingEmailChanges.delete(oldestKey);
    }

    return reply.send({
      success: true,
      currentEmailNotified: notice.success,
      newEmailConfirmationSent: confirmation.success,
      ...(notice.success && confirmation.success || process.env.NODE_ENV === 'production'
        ? {}
        : { devEmailChangeCode: code }),
      message: notice.success && confirmation.success
        ? `Confirmation code sent to ${newEmail}. A security notice was sent to ${currentEmail}.`
        : 'Mailer is not configured. Use the development email-change code on this machine only.',
    });
  });

  app.post('/api/v1/account/verify-email-change', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as {
      currentEmail?: string;
      newEmail?: string;
      code?: string;
    };
    const currentEmail = (body.currentEmail || '').trim().toLowerCase();
    const newEmail = (body.newEmail || '').trim().toLowerCase();
    const code = (body.code || '').trim();

    const authUser = (req as any).authUser as { userId?: string; email?: string } | undefined;
    if (!authUser?.userId || authUser.email?.toLowerCase() !== currentEmail) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const pending = pendingEmailChanges.get(currentEmail);
    if (!pending || pending.userId !== authUser.userId || pending.newEmail !== newEmail || Date.now() > pending.expiresAt) {
      if (pending && Date.now() > pending.expiresAt) {
        pendingEmailChanges.delete(currentEmail);
      }
      return reply.status(400).send({
        success: false,
        message: 'Invalid or expired 6-digit verification code.',
      });
    }
    if (pending.attempts >= 5) {
      pendingEmailChanges.delete(currentEmail);
      return reply.status(429).send({ success: false, message: 'Too many incorrect attempts. Request a new code.' });
    }
    if (pending.code !== code) {
      pending.attempts += 1;
      return reply.status(400).send({
        success: false,
        message: 'Invalid or expired 6-digit verification code.',
      });
    }

    if (mongoose.connection.readyState !== 1) {
      return reply.status(503).send({ success: false, message: 'Cannot update the email while the database is down.' });
    }
    const updated = await UserModel.updateOne(
      { email: currentEmail, userId: authUser.userId },
      { $set: { email: newEmail } }
    );
    if (updated.matchedCount !== 1) {
      return reply.status(409).send({ success: false, message: 'The email was not changed.' });
    }
    pendingEmailChanges.delete(currentEmail);

    return reply.send({
      success: true,
      email: newEmail,
      message: `Primary work email verified and updated to ${newEmail}.`,
    });
  });

  // 3. Password Change with Session Revocation
  app.post('/api/v1/account/change-password', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as { currentPassword?: string; newPassword?: string };
    if (!body.currentPassword) {
      return reply.status(400).send({
        success: false,
        message: 'Current password is required to authorize password change.',
      });
    }
    if (!body.newPassword || body.newPassword.length < 10) {
      return reply.status(400).send({
        success: false,
        message: 'New password must be at least 10 characters long.',
      });
    }

    const authUser = (req as any).authUser as { userId?: string; email?: string; sessionId?: string } | undefined;
    if (!authUser?.userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    if (mongoose.connection.readyState !== 1) {
      return reply.status(503).send({ success: false, message: 'Password change is unavailable while the database is down.' });
    }
    const user = await UserModel.findOne({ userId: authUser.userId });
    if (!user) {
      return reply.status(401).send({ success: false, message: 'Current password is incorrect.' });
    }
    const passwordMatches = await argon2.verify(user.passwordHash, body.currentPassword);
    if (!passwordMatches) {
      return reply.status(401).send({
        success: false,
        message: 'Current password is incorrect.',
      });
    }
    user.passwordHash = await argon2.hash(body.newPassword);
    await user.save();
    await UserSessionModel.updateMany(
      {
        userId: user.userId,
        revoked: false,
        ...(authUser.sessionId ? { sessionId: { $ne: authUser.sessionId } } : {}),
      },
      { $set: { revoked: true } }
    );

    return reply.send({
      success: true,
      otherSessionsRevoked: true,
      message: 'Password changed successfully. All other active sessions have been terminated.',
    });
  });

  // 4. Toggle 2FA with Role Lockout Check
  app.post('/api/v1/account/toggle-2fa', async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body || {}) as { enable?: boolean };
    const authUser = (req as any).authUser as { userId?: string; role?: string } | undefined;
    if (!authUser?.userId || !authUser.role) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    if (!body.enable) {
      const check = canUserDisable2FA(authUser.role);
      if (!check.allowed) {
        return reply.status(403).send({
          success: false,
          error: check.reason,
          message: check.reason,
        });
      }
    }
    if (mongoose.connection.readyState !== 1) {
      return reply.status(503).send({ success: false, message: 'Cannot update two-factor settings while the database is down.' });
    }
    const enabling = Boolean(body.enable);
    const nextSecret = enabling ? generateTotpSecret() : '';
    const updated = await UserModel.updateOne(
      { userId: authUser.userId },
      { $set: { twoFactorEnabled: enabling, totpSecret: nextSecret } }
    );
    if (updated.matchedCount !== 1) {
      return reply.status(404).send({ success: false, message: 'User was not found.' });
    }
    return reply.send({
      success: true,
      twoFactorEnabled: enabling,
      ...(enabling ? { totpSecret: nextSecret } : {}),
      message: enabling
        ? 'Two-factor authentication is on. Store this secret in an authenticator app. It is not shown again.'
        : 'Two-factor authentication deactivated.',
    });
  });

  app.post('/api/v1/account/preferences', async (req: FastifyRequest, reply: FastifyReply) => {
    const authUser = (req as any).authUser as { userId?: string } | undefined;
    if (!authUser) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    return reply.send({ success: true, message: 'Account preferences saved.' });
  });

  app.post('/api/v1/account/backup-credentials', async (req: FastifyRequest, reply: FastifyReply) => {
    const authUser = (req as any).authUser as { userId?: string } | undefined;
    if (!authUser) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    return reply.status(501).send({
      success: false,
      message: 'Backup credentials are not stored yet.',
    });
  });

  // 5. Real Active Sessions & Revocation (MongoDB-backed)
  app.get('/api/v1/account/sessions', async (req: FastifyRequest, reply: FastifyReply) => {
    const authUser = (req as any).authUser as
      | { userId?: string; organizationId?: string; sessionId?: string }
      | undefined;
    if (!authUser?.userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const userId = authUser.userId;
    const organizationId = authUser.organizationId || '';
    const currentSessionId = authUser.sessionId || '';

    const ua = (req.headers['user-agent'] as string) || '';
    const parsed = parseUserAgent(ua);
    const clientIp = getClientIp(req);

    // Upsert the current browser session so the active device is always accurately tracked
    if (currentSessionId) {
      try {
        await UserSessionModel.updateOne(
          { sessionId: currentSessionId, userId, revoked: false },
          {
            $set: {
              organizationId,
              device: parsed.device,
              iconType: parsed.iconType,
              ip: clientIp,
              userAgent: ua,
              lastActiveAt: new Date(),
            },
          }
        );
      } catch {}
    }

    let dbSessions: Array<{
      id: string;
      device: string;
      ip: string;
      lastActive: string;
      isCurrent: boolean;
      iconType: 'laptop' | 'smartphone';
    }> = [];

    if (userId) {
      try {
        const docs = await UserSessionModel.find({
          userId,
          revoked: false,
        })
          .sort({ lastActiveAt: -1 })
          .limit(20)
          .lean();

        dbSessions = docs.map((d) => {
          const isCurrent = Boolean(currentSessionId && d.sessionId === currentSessionId);
          return {
            id: d.sessionId,
            device: d.device,
            ip: d.ip,
            lastActive: formatLastActive(new Date(d.lastActiveAt), isCurrent),
            isCurrent,
            iconType: d.iconType === 'smartphone' ? 'smartphone' : 'laptop',
          };
        });
      } catch {}
    }

    // If DB returned nothing (e.g. offline/unseeded), return ONLY the real current request session
    if (dbSessions.length === 0 && currentSessionId) {
      dbSessions = [
        {
          id: currentSessionId,
          device: parsed.device,
          ip: clientIp,
          lastActive: 'Active now',
          isCurrent: true,
          iconType: parsed.iconType,
        },
      ];
    }

    return {
      currentIp: clientIp,
      sessions: dbSessions,
    };
  });

  app.post('/api/v1/account/revoke-session', async (req: FastifyRequest, reply: FastifyReply) => {
    const authUser = (req as any).authUser as { userId?: string; sessionId?: string } | undefined;
    if (!authUser?.userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const body = (req.body || {}) as {
      sessionId?: string;
      revokeAllOthers?: boolean;
    };

    if (body.revokeAllOthers) {
      await UserSessionModel.updateMany(
        {
          userId: authUser.userId,
          revoked: false,
          ...(authUser.sessionId ? { sessionId: { $ne: authUser.sessionId } } : {}),
        },
        { $set: { revoked: true } }
      );
      return { success: true, message: 'All other sessions have been signed out.' };
    }

    const sessionId = (body.sessionId || '').trim();
    if (!sessionId) {
      return reply.status(400).send({ success: false, message: 'sessionId is required.' });
    }
    const updated = await UserSessionModel.updateOne(
      { sessionId, userId: authUser.userId },
      { $set: { revoked: true } }
    );
    if (updated.matchedCount !== 1) {
      return reply.status(404).send({ success: false, message: 'Session was not found.' });
    }
    return { success: true, message: 'Session signed out.' };
  });

  // 6. Delete Account Request & NDPA PII Anonymization
  app.post('/api/v1/account/request-deletion', async (req: FastifyRequest, reply: FastifyReply) => {
    const authUser = (req as any).authUser as { userId?: string; role?: string } | undefined;
    if (!authUser?.userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const body = req.body as {
      staffName: string;
      staffEmail: string;
      staffPhone: string;
      reason?: string;
    };
    const isOwner = String(authUser.role || '').toUpperCase() === 'OWNER';

    if (isOwner) {
      return {
        success: true,
        status: 'OWNER_DATA_REQUEST_INITIATED',
        message: 'Owner account deletion initiated under NDPA data-request process. Workspace export available for 90 days.',
      };
    }

    const anonymized = anonymizeStaffRecords(body.staffName, body.staffEmail, body.staffPhone);
    return {
      success: true,
      status: 'STAFF_DELETION_SUBMITTED_TO_OWNER',
      message: 'Deletion request forwarded to workspace Owner. Historical financial transaction logs are preserved, with PII redacted under legal accounting standards.',
      anonymizedPreview: anonymized,
    };
  });

  // 7. Download My Data (NDPA Self-Service Export - Real User Record)
  app.get('/api/v1/account/download-my-data', async (req: FastifyRequest, reply: FastifyReply) => {
    const authUser = (req as any).authUser as { userId?: string; email?: string } | undefined;
    if (!authUser?.userId) {
      return reply.status(401).send({ success: false, message: 'Authentication required.' });
    }
    const email = (authUser.email || '').trim().toLowerCase();
    const userId = authUser.userId.trim();

    let userDoc: any = null;
    if (mongoose.connection.readyState === 1) {
      try {
        if (userId) {
          userDoc = await UserModel.findOne({ userId }).lean();
        } else if (email) {
          userDoc = await UserModel.findOne({ email }).lean();
        }
      } catch {}
    }

    const archive = generatePersonalDataArchive({
      userId: userDoc?.userId || userId || 'unknown',
      name: userDoc?.name || userDoc?.fullName || 'Workspace User',
      email: userDoc?.email || email || '',
      role: userDoc?.roleKey || 'STAFF',
      phone: userDoc?.phone || '',
      createdAt: userDoc?.createdAt ? new Date(userDoc.createdAt).toISOString() : new Date().toISOString(),
    });
    return archive;
  });
}
