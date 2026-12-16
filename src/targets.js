// The group's weekly target: one goal per person ("30 km each"), which only takes effect
// once everyone who shares on the board has agreed to it.
//
// There is at most one active target and at most one pending proposal. Proposing again
// replaces the pending proposal ("re-set"). The active target stays until a new one is
// agreed. One decline cancels a proposal. Agreement is checked against whoever is sharing
// right now, so if someone joins they need to agree too, and if someone stops sharing
// they no longer hold it up.
//
// On D1 there are no interactive transactions: each action reads what it needs, then
// writes with one statement or one batch (atomic). Races are caught by conditions in the
// SQL itself ("… WHERE id = ? AND status = 'pending'"); when a condition fails, nothing
// changes and the caller gets a 409.
import { athleteKey } from './leaderboard.js';

export const TARGET_LIMITS = {
  distance: { min: 1000, max: 1_000_000, label: 'between 1 and 1,000 km' }, // metres
  movingTime: { min: 600, max: 360_000, label: 'between 10 minutes and 100 hours' }, // seconds
};

export class TargetError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const CHANGED = 'That proposal has changed. Have another look.';
const NOT_SHARING = 'Share your weekly totals to set or vote on the group target.';

export function createTargets(db) {
  /** Both target rows (active and pending) with the proposer's nickname, the sharing members, and agreements. */
  async function load() {
    const [rows, members] = await Promise.all([
      db.all(`SELECT t.*, a.nickname AS proposer_name
                FROM targets t LEFT JOIN athletes a ON a.id = t.proposed_by`),
      db.all('SELECT id, nickname FROM athletes WHERE share_opt_in = 1 ORDER BY nickname COLLATE NOCASE'),
    ]);
    const pending = rows.find((r) => r.status === 'pending') ?? null;
    const agreed = new Set(pending
      ? (await db.all("SELECT athlete_id FROM target_votes WHERE target_id = ? AND vote = 'agree'", pending.id))
        .map((v) => v.athlete_id)
      : []);
    return { active: rows.find((r) => r.status === 'active') ?? null, pending, members, agreed };
  }

  /** Activates the pending proposal if everyone sharing has agreed. Returns the resulting state. */
  async function resolve(s) {
    const { pending, members, agreed } = s;
    if (!pending || members.length === 0 || !members.every((m) => agreed.has(m.id))) return s;
    const decidedAt = Date.now();
    const [, activated] = await db.batch([
      // Only if the proposal is still there: a decline may have just removed it.
      db.stmt(`DELETE FROM targets WHERE status = 'active'
                AND EXISTS (SELECT 1 FROM targets WHERE id = ? AND status = 'pending')`, pending.id),
      db.stmt("UPDATE targets SET status = 'active', decided_at = ? WHERE id = ? AND status = 'pending'",
        decidedAt, pending.id),
    ]);
    if (!activated.changes) return load(); // something changed under us: show what's there now
    return { ...s, active: { ...pending, status: 'active', decided_at: decidedAt }, pending: null, agreed: new Set() };
  }

  async function requireSharing(athleteId) {
    const row = await db.one('SELECT share_opt_in FROM athletes WHERE id = ?', athleteId);
    if (row?.share_opt_in !== 1) throw new TargetError(NOT_SHARING, 403);
  }

  /** Proposes a target, replacing any pending proposal. The proposer agrees automatically. */
  async function propose(athleteId, { metric, value }) {
    await requireSharing(athleteId);
    const limits = TARGET_LIMITS[metric];
    if (!limits) throw new TargetError('Pick distance or time.', 400);
    const n = Number(value);
    if (typeof value !== 'number' || !Number.isFinite(n) || n < limits.min || n > limits.max) {
      throw new TargetError(`Pick a target ${limits.label}.`, 400);
    }
    const rounded = metric === 'distance' ? Math.round(n / 100) * 100 : Math.round(n / 60) * 60;
    const active = await db.one("SELECT metric, value FROM targets WHERE status = 'active'");
    if (active && active.metric === metric && active.value === rounded) {
      throw new TargetError("That's already the group's target.", 409);
    }
    const now = Date.now();
    await db.batch([
      db.stmt("DELETE FROM targets WHERE status = 'pending'"), // votes go with it (cascade)
      db.stmt("INSERT INTO targets (metric, value, proposed_by, status, created_at) VALUES (?, ?, ?, 'pending', ?)",
        metric, rounded, athleteId, now),
      db.stmt(`INSERT INTO target_votes (target_id, athlete_id, vote, voted_at)
               SELECT id, ?, 'agree', ? FROM targets WHERE status = 'pending'`, athleteId, now),
    ]);
  }

  /** Agrees to or declines the pending proposal `id`. A decline cancels it. */
  async function vote(athleteId, { id, vote: choice }) {
    await requireSharing(athleteId);
    if (choice !== 'agree' && choice !== 'decline') throw new TargetError('Vote agree or decline.', 400);
    const targetId = Number(id);
    if (!Number.isSafeInteger(targetId)) throw new TargetError(CHANGED, 409);
    if (choice === 'decline') {
      const { changes } = await db.run("DELETE FROM targets WHERE id = ? AND status = 'pending'", targetId);
      if (!changes) throw new TargetError(CHANGED, 409);
      return { declined: true };
    }
    // The WHERE EXISTS makes a vote on a replaced or cancelled proposal a no-op (changes = 0).
    const now = Date.now();
    const { changes } = await db.run(
      `INSERT INTO target_votes (target_id, athlete_id, vote, voted_at)
       SELECT ?, ?, 'agree', ? WHERE EXISTS (SELECT 1 FROM targets WHERE id = ? AND status = 'pending')
       ON CONFLICT(target_id, athlete_id) DO UPDATE SET vote = excluded.vote, voted_at = excluded.voted_at`,
      targetId, athleteId, now, targetId,
    );
    if (!changes) throw new TargetError(CHANGED, 409);
    return { declined: false };
  }

  /** The proposer (or anyone sharing, if the proposer has left) withdraws the pending proposal. */
  async function withdraw(athleteId, { id }) {
    await requireSharing(athleteId);
    const pending = await db.one("SELECT id, proposed_by FROM targets WHERE status = 'pending'");
    if (!pending || pending.id !== Number(id)) throw new TargetError(CHANGED, 409);
    if (pending.proposed_by !== null && pending.proposed_by !== athleteId) {
      throw new TargetError('Only the person who proposed it can withdraw it. You can decline it instead.', 403);
    }
    const { changes } = await db.run("DELETE FROM targets WHERE id = ? AND status = 'pending'", pending.id);
    if (!changes) throw new TargetError(CHANGED, 409);
  }

  /** What the viewer sees. Activates an agreed proposal first. Pending details only for people who share. */
  async function state(viewerId) {
    const { active, pending, members, agreed } = await resolve(await load());
    const sharing = members.some((m) => m.id === viewerId);

    let pendingOut = null;
    if (pending && sharing) {
      const proposer = pending.proposed_by;
      pendingOut = {
        id: pending.id,
        metric: pending.metric,
        value: pending.value,
        proposedBy: proposer === viewerId ? 'You' : (proposer !== null && pending.proposer_name) || 'Someone who left',
        proposedByYou: proposer === viewerId,
        canWithdraw: proposer === viewerId || proposer === null,
        proposedAt: new Date(pending.created_at).toISOString(),
        youAgreed: agreed.has(viewerId),
        votes: members.map((m) => ({
          key: athleteKey(m.id),
          nickname: m.nickname,
          isYou: m.id === viewerId,
          agreed: agreed.has(m.id),
        })),
      };
    }

    return {
      active: active
        ? { metric: active.metric, value: active.value, agreedAt: new Date(active.decided_at).toISOString() }
        : null,
      pending: pendingOut,
    };
  }

  return { state, propose, vote, withdraw };
}
