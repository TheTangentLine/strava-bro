// The group's weekly target: a run distance and a walk distance per person ("10 km run + 5 km
// walk"), which takes effect once more than half of the people sharing on the board agree.
//
// There is at most one active target and at most one pending proposal. Proposing again
// replaces the pending proposal ("re-set"). The active target stays until a new one is
// agreed. A proposal fails once enough people decline that a majority can't be reached.
// Votes are counted against whoever is sharing right now, so the majority moves as people
// start or stop sharing.
//
// On D1 there are no interactive transactions: each action reads what it needs, then
// writes with one statement or one batch (atomic). Races are caught by conditions in the
// SQL itself ("… WHERE id = ? AND status = 'pending'"); when a condition fails, nothing
// changes and the caller gets a 409.
import { athleteKey } from './leaderboard.js';
import { goalFromRow } from './goal.js';

/** Each part of a target, in metres: 0 (not part of it) or between 1 and 500 km. */
export const PART_LIMITS = { min: 1000, max: 500_000, label: 'between 1 and 500 km' };

/** More than half of `members` people. */
export const majority = (members) => Math.floor(members / 2) + 1;

export class TargetError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const CHANGED = 'That proposal has changed. Have another look.';
const NOT_SHARING = 'Share your weekly totals to set or vote on the group target.';

export function createTargets(db) {
  /** Both target rows (active and pending) with the proposer's nickname, the sharing members, and votes. */
  async function load() {
    const [rows, members] = await Promise.all([
      db.all(`SELECT t.*, a.nickname AS proposer_name
                FROM targets t LEFT JOIN athletes a ON a.id = t.proposed_by`),
      db.all('SELECT id, nickname FROM athletes WHERE share_opt_in = 1 ORDER BY nickname COLLATE NOCASE'),
    ]);
    const pending = rows.find((r) => r.status === 'pending') ?? null;
    const votes = new Map(pending
      ? (await db.all('SELECT athlete_id, vote FROM target_votes WHERE target_id = ?', pending.id))
        .map((v) => [v.athlete_id, v.vote])
      : []);
    return { active: rows.find((r) => r.status === 'active') ?? null, pending, members, votes };
  }

  const tally = ({ members, votes }) => ({
    agrees: members.filter((m) => votes.get(m.id) === 'agree').length,
    declines: members.filter((m) => votes.get(m.id) === 'decline').length,
    needed: majority(members.length),
  });

  /**
   * Activates the pending proposal once a majority of people sharing agree, or drops it once
   * enough have declined that it can't get there. Returns the resulting state.
   */
  async function resolve(s) {
    const { pending, members } = s;
    if (!pending || members.length === 0) return s;
    const { agrees, declines, needed } = tally(s);
    if (agrees >= needed) {
      const decidedAt = Date.now();
      const [, activated] = await db.batch([
        // Only if the proposal is still there: it may have just been replaced or withdrawn.
        db.stmt(`DELETE FROM targets WHERE status = 'active'
                  AND EXISTS (SELECT 1 FROM targets WHERE id = ? AND status = 'pending')`, pending.id),
        db.stmt("UPDATE targets SET status = 'active', decided_at = ? WHERE id = ? AND status = 'pending'",
          decidedAt, pending.id),
      ]);
      if (!activated.changes) return load(); // something changed under us: show what's there now
      return { ...s, active: { ...pending, status: 'active', decided_at: decidedAt }, pending: null, votes: new Map() };
    }
    if (declines > members.length - needed) {
      await db.run("DELETE FROM targets WHERE id = ? AND status = 'pending'", pending.id);
      return { ...s, pending: null, votes: new Map() };
    }
    return s;
  }

  async function requireSharing(athleteId) {
    const row = await db.one('SELECT share_opt_in FROM athletes WHERE id = ?', athleteId);
    if (row?.share_opt_in !== 1) throw new TargetError(NOT_SHARING, 403);
  }

  /** A part of the target in metres, rounded to 100 m: 0, or within PART_LIMITS. */
  function part(value, name) {
    if (value === undefined || value === null || value === 0) return 0;
    const n = Number(value);
    if (typeof value !== 'number' || !Number.isFinite(n) || n < PART_LIMITS.min || n > PART_LIMITS.max) {
      throw new TargetError(`Pick a ${name} distance ${PART_LIMITS.label}, or leave it at 0.`, 400);
    }
    return Math.round(n / 100) * 100;
  }

  /** Proposes { run, walk } (metres), replacing any pending proposal. The proposer agrees automatically. */
  async function propose(athleteId, body) {
    await requireSharing(athleteId);
    const run = part(body?.run, 'run');
    const walk = part(body?.walk, 'walk');
    if (!run && !walk) throw new TargetError('Set a run distance, a walk distance, or both.', 400);
    const active = goalFromRow(await db.one("SELECT run_value, walk_value, total_value FROM targets WHERE status = 'active'"));
    if (active && active.run === run && active.walk === walk && !active.total) {
      throw new TargetError("That's already the group's target.", 409);
    }
    const now = Date.now();
    await db.batch([
      db.stmt("DELETE FROM targets WHERE status = 'pending'"), // votes go with it (cascade)
      db.stmt(`INSERT INTO targets (metric, value, run_value, walk_value, total_value, proposed_by, status, created_at)
               VALUES ('distance', ?, ?, ?, 0, ?, 'pending', ?)`, run + walk, run, walk, athleteId, now),
      db.stmt(`INSERT INTO target_votes (target_id, athlete_id, vote, voted_at)
               SELECT id, ?, 'agree', ? FROM targets WHERE status = 'pending'`, athleteId, now),
    ]);
  }

  /** Agrees to or declines the pending proposal `id`. You can change your vote while it's pending. */
  async function vote(athleteId, { id, vote: choice }) {
    await requireSharing(athleteId);
    if (choice !== 'agree' && choice !== 'decline') throw new TargetError('Vote agree or decline.', 400);
    const targetId = Number(id);
    if (!Number.isSafeInteger(targetId)) throw new TargetError(CHANGED, 409);
    // The WHERE EXISTS makes a vote on a replaced or finished proposal a no-op (changes = 0).
    const { changes } = await db.run(
      `INSERT INTO target_votes (target_id, athlete_id, vote, voted_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM targets WHERE id = ? AND status = 'pending')
       ON CONFLICT(target_id, athlete_id) DO UPDATE SET vote = excluded.vote, voted_at = excluded.voted_at`,
      targetId, athleteId, choice, Date.now(), targetId,
    );
    if (!changes) throw new TargetError(CHANGED, 409);
    return { declined: choice === 'decline' };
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

  /** What the viewer sees. Settles the proposal first. Pending details only for people who share. */
  async function state(viewerId) {
    const s = await resolve(await load());
    const { active, pending, members, votes } = s;
    const sharing = members.some((m) => m.id === viewerId);

    let pendingOut = null;
    if (pending && sharing) {
      const proposer = pending.proposed_by;
      const { agrees, declines, needed } = tally(s);
      pendingOut = {
        id: pending.id,
        ...goalFromRow(pending),
        proposedBy: proposer === viewerId ? 'You' : (proposer !== null && pending.proposer_name) || 'Someone who left',
        proposedByYou: proposer === viewerId,
        canWithdraw: proposer === viewerId || proposer === null,
        proposedAt: new Date(pending.created_at).toISOString(),
        yourVote: votes.get(viewerId) ?? null,
        agrees,
        declines,
        needed,
        members: members.length,
        votes: members.map((m) => ({
          key: athleteKey(m.id),
          nickname: m.nickname,
          isYou: m.id === viewerId,
          vote: votes.get(m.id) ?? null,
        })),
      };
    }

    return {
      active: active ? { ...goalFromRow(active), agreedAt: new Date(active.decided_at).toISOString() } : null,
      pending: pendingOut,
    };
  }

  return { state, propose, vote, withdraw };
}
