import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { closeSync, constants, fchmodSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { emailAddress, HttpError } from './validation.mjs';

const inviteLifetime = 30 * 60 * 1000;
const day = 24 * 60 * 60 * 1000;
const sessionLifetime = 365 * day;
const sessionRenewInterval = 30 * day;
const newToken = () => randomBytes(32).toString('base64url');
const validToken = (token) => typeof token === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(token);
const tokenHash = (token) => createHash('sha256').update(token).digest('hex');

const selectComment = `
  SELECT comments.*, users.name AS author_name
  FROM comments JOIN users ON users.id = comments.author_id
`;

function view({ project, page, id, number, body, done, metadata, screen, revision,
  created_at, updated_at, edit_history, author_id, author_name, review_status, proposal }) {
  return {
    project, page, id, number, text: body, done: Boolean(done), screen, revision,
    metadata: JSON.parse(metadata),
    createdAt: created_at, updatedAt: updated_at, editHistory: JSON.parse(edit_history),
    author: { id: author_id, name: author_name },
    reviewStatus: review_status,
    proposal: proposal === null ? null : JSON.parse(proposal),
  };
}

function commentsWhere({ project, page, prefix }) {
  if (page !== null) {
    return { condition: 'comments.project = ? AND comments.page = ?', parameters: [project, page] };
  }
  if (prefix === '/') {
    return { condition: 'comments.project = ?', parameters: [project] };
  }
  const boundary = prefix + '/';
  return {
    condition: 'comments.project = ? AND (comments.page = ? OR substr(comments.page, 1, ?) = ?)',
    parameters: [project, prefix, boundary.length, boundary],
  };
}

export class ReviewStore {
  constructor(path, now = Date.now) {
    this.now = now;
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const descriptor = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
      try {
        fchmodSync(descriptor, 0o600);
      } finally {
        closeSync(descriptor);
      }
    }
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('designer', 'reviewer'))
      ) STRICT;
      CREATE TABLE IF NOT EXISTS invites (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES users(id),
        expires_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS comments (
        project TEXT NOT NULL,
        page TEXT NOT NULL,
        id TEXT NOT NULL,
        number INTEGER NOT NULL,
        body TEXT NOT NULL,
        metadata TEXT NOT NULL,
        screen TEXT NOT NULL,
        revision TEXT NOT NULL,
        author_id TEXT NOT NULL REFERENCES users(id),
        done INTEGER NOT NULL DEFAULT 0 CHECK(done IN (0, 1)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        edit_history TEXT NOT NULL DEFAULT '[]',
        review_status TEXT NOT NULL DEFAULT 'open' CHECK(review_status IN ('open', 'ready', 'proposed')),
        proposal TEXT,
        PRIMARY KEY(project, page, id),
        UNIQUE(project, page, number)
      ) STRICT;
    `);
  }

  close() {
    this.db.close();
  }

  transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  issueInvite(value, role) {
    const email = emailAddress(value);
    if (role !== undefined && role !== 'designer' && role !== 'reviewer') {
      throw new HttpError(400, 'Use designer or reviewer as the invite role.');
    }
    return this.transaction(() => {
      let user = this.db.prepare('SELECT id, role FROM users WHERE email = ?').get(email);
      if (user && role !== undefined && user.role !== role) {
        throw new HttpError(409, `This account already has the ${user.role} role.`);
      }
      if (!user) {
        user = { id: randomUUID(), role: role ?? 'designer' };
        const name = email.split('@')[0].replace(/[._+-]+/g, ' ').trim() || email;
        this.db.prepare('INSERT INTO users (id, email, name, role) VALUES (?, ?, ?, ?)')
          .run(user.id, email, name, user.role);
      }
      this.db.prepare('DELETE FROM invites WHERE expires_at <= ?').run(this.now());
      const token = newToken();
      this.db.prepare('INSERT INTO invites (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash(token), user.id, this.now() + inviteLifetime);
      return token;
    });
  }

  redeemInvite(token) {
    if (!validToken(token)) throw new HttpError(401, 'This invitation is invalid or expired.');
    return this.transaction(() => {
      const invite = this.db.prepare(`
        DELETE FROM invites WHERE token_hash = ? AND expires_at > ? RETURNING user_id
      `).get(tokenHash(token), this.now());
      if (!invite) throw new HttpError(401, 'This invitation is invalid or expired.');
      const session = newToken();
      const expiresAt = this.now() + sessionLifetime;
      this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(this.now());
      this.db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
        .run(tokenHash(session), invite.user_id, expiresAt);
      const user = this.db.prepare('SELECT id, name, role FROM users WHERE id = ?').get(invite.user_id);
      return { user, session, maxAge: sessionLifetime / 1000 };
    });
  }

  session(token, { renew = false } = {}) {
    if (!validToken(token)) return null;
    const now = this.now();
    const hash = tokenHash(token);
    const find = this.db.prepare(`
      SELECT users.id, users.name, users.role, sessions.expires_at
      FROM sessions JOIN users ON users.id = sessions.user_id
      WHERE sessions.token_hash = ? AND sessions.expires_at > ?
    `);
    let current = find.get(hash, now);
    const renewBy = now + sessionLifetime - sessionRenewInterval;
    if (renew && current && current.expires_at <= renewBy) {
      this.db.prepare(`
        UPDATE sessions SET expires_at = ?
        WHERE token_hash = ? AND expires_at > ? AND expires_at <= ?
      `).run(now + sessionLifetime, hash, now, renewBy);
      current = find.get(hash, now);
    }
    if (!current) return null;
    const { expires_at, ...user } = current;
    return { user, maxAge: Math.ceil((expires_at - now) / 1000) };
  }

  identity(token) {
    return this.session(token)?.user ?? null;
  }

  signOut(token) {
    if (validToken(token)) {
      this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash(token));
    }
  }

  list(scope, { newestFirst = false } = {}) {
    const { condition, parameters } = commentsWhere(scope);
    const order = newestFirst ? 'comments.created_at DESC, comments.number DESC' : 'comments.number';
    return this.db.prepare(
      `${selectComment} WHERE ${condition} ORDER BY ${order}`,
    ).all(...parameters).map(view);
  }

  find({ project, page }, id) {
    return this.db.prepare(
      `${selectComment} WHERE comments.project = ? AND comments.page = ? AND comments.id = ?`,
    ).get(project, page, id);
  }

  comment(scope, id) {
    const comment = this.find(scope, id);
    if (!comment) throw new HttpError(404, 'Feedback not found.');
    return comment;
  }

  owns(comment, user) {
    if (comment.author_id !== user.id) {
      throw new HttpError(403, 'You can only change feedback you created.');
    }
  }

  updatedAt(previous) {
    return new Date(Math.max(this.now(), previous ? Date.parse(previous) + 1 : 0)).toISOString();
  }

  mutate(scope, operation, user) {
    return this.transaction(() => {
      const { project, page } = scope;
      if (operation.kind === 'add') {
        const existing = this.find(scope, operation.id);
        const metadata = JSON.stringify(operation.metadata);
        if (existing) {
          if (existing.author_id !== user.id || existing.body !== operation.text || existing.metadata !== metadata) {
            throw new HttpError(409, 'This feedback ID is already in use.');
          }
        } else {
          const next = this.db.prepare(
            'SELECT COALESCE(MAX(number), 0) + 1 AS number FROM comments WHERE project = ? AND page = ?',
          ).get(project, page).number;
          const at = this.updatedAt();
          this.db.prepare(`
            INSERT INTO comments (
              project, page, id, number, body, metadata, screen, revision, author_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(project, page, operation.id, next, operation.text, metadata,
            operation.screen, operation.revision, user.id, at, at);
        }
      } else if (operation.kind === 'setDone') {
        const update = this.db.prepare(
          'UPDATE comments SET done = ?, updated_at = ? WHERE project = ? AND page = ? AND id = ?',
        );
        for (const id of operation.ids) {
          const current = this.comment(scope, id);
          if (user.role !== 'reviewer') this.owns(current, user);
          if (Boolean(current.done) !== operation.done) {
            update.run(Number(operation.done), this.updatedAt(current.updated_at), project, page, id);
          }
        }
      } else {
        const current = this.comment(scope, operation.id);
        this.owns(current, user);
        if (operation.kind === 'delete') {
          this.db.prepare('DELETE FROM comments WHERE project = ? AND page = ? AND id = ?')
            .run(project, page, operation.id);
        } else if (operation.text !== current.body) {
          const at = this.updatedAt(current.updated_at);
          const history = JSON.parse(current.edit_history);
          history.push({ field: 'text', oldValue: current.body, newValue: operation.text, at });
          this.db.prepare(`
            UPDATE comments SET body = ?, updated_at = ?, edit_history = ?, review_status = 'open', proposal = NULL
            WHERE project = ? AND page = ? AND id = ?
          `).run(operation.text, at, JSON.stringify(history), project, page, operation.id);
        }
      }
      return this.list(scope);
    });
  }

  markReady(scope, id) {
    return this.transaction(() => {
      const current = this.comment(scope, id);
      if (current.review_status === 'ready') return view(current);
      if (current.review_status !== 'open') {
        throw new HttpError(409, 'This feedback already has a proposal.');
      }
      this.db.prepare(`
        UPDATE comments SET review_status = 'ready', updated_at = ?
        WHERE project = ? AND page = ? AND id = ?
      `).run(this.updatedAt(current.updated_at), scope.project, scope.page, id);
      return view(this.comment(scope, id));
    });
  }

  ready(scope) {
    const { condition, parameters } = commentsWhere(scope);
    return this.db.prepare(
      `${selectComment} WHERE ${condition} AND review_status = 'ready'
       ORDER BY updated_at, number`,
    ).all(...parameters).map(view);
  }

  recordProposal(scope, id, expectedUpdatedAt, proposal) {
    return this.transaction(() => {
      const current = this.comment(scope, id);
      if (current.review_status !== 'ready' || current.updated_at !== expectedUpdatedAt) {
        throw new HttpError(409, 'Feedback changed. Read the current harness queue before retrying.');
      }
      this.db.prepare(`
        UPDATE comments SET review_status = 'proposed', proposal = ?, updated_at = ?
        WHERE project = ? AND page = ? AND id = ?
      `).run(JSON.stringify(proposal), this.updatedAt(current.updated_at), scope.project, scope.page, id);
      return view(this.comment(scope, id));
    });
  }
}
