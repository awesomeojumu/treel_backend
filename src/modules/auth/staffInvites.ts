export interface StoredStaffInvite {
  token: string;
  email: string;
  fullName: string;
  roleKey: string;
  organizationId: string;
  branchId: string;
  agencyName: string;
  inviterName: string;
  expiresAt: number;
  redeemed: boolean;
  revoked: boolean;
  maxSeats: number;
}

// shortcut: in-memory invites, move to MongoDB before multi-instance deploy
const staffInvites = new Map<string, StoredStaffInvite>();

export function saveStaffInvite(invite: StoredStaffInvite): void {
  staffInvites.set(invite.token, invite);
  if (staffInvites.size > 500) {
    const oldest = staffInvites.keys().next().value;
    if (oldest) staffInvites.delete(oldest);
  }
}

export function getStaffInvite(token: string): StoredStaffInvite | undefined {
  return staffInvites.get(token);
}

export function markStaffInviteRedeemed(token: string): void {
  const invite = staffInvites.get(token);
  if (invite) invite.redeemed = true;
}
