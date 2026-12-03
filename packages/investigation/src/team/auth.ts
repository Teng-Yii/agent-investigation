import {
  randomBytes,
  randomUUID,
  scrypt as derive,
  timingSafeEqual,
  createHash,
} from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./db.js";
import { administrator } from "./access.js";
import { TeamError, text, uuid } from "./errors.js";
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const csrfToken = (token: string) => digest("team-csrf:" + token);
const scrypt = (password: string, salt: string) =>
  new Promise<Buffer>((resolve, reject) =>
    derive(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (e, key) => (e ? reject(e) : resolve(key)),
    ),
  );
export async function passwordHash(password: unknown) {
  if (
    typeof password !== "string" ||
    password.length < 12 ||
    password.length > 256
  )
    throw new TeamError("INVALID_INPUT", "密码需为 12–256 个字符");
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${(await scrypt(password, salt)).toString("hex")}`;
}
async function verify(password: string, hash: string) {
  const [, salt, key] = hash.split(":");
  const derived = await scrypt(password, salt || "unavailable-account");
  const expected = Buffer.from(key || "", "hex");
  return (
    expected.length === derived.length && timingSafeEqual(expected, derived)
  );
}
export class TeamAuth {
  private localOwnerId?: string;
  constructor(
    private pool: Pool,
    private sessionNamespace = "",
  ) {}

  private async issueSession(db: PoolClient, userId: string) {
    await db.query("DELETE FROM team_sessions WHERE expires_at<now()");
    const token = randomBytes(32).toString("hex");
    await db.query(
      "INSERT INTO team_sessions(token_hash,user_id,expires_at) VALUES($1,$2,now()+interval '8 hours')",
      [digest(this.sessionNamespace + token), userId],
    );
    return token;
  }

  async localSession(
    configuredOwner: string | undefined,
    current: string,
    expectedOwner?: string,
  ) {
    if (!this.sessionNamespace)
      throw new TeamError("FORBIDDEN", "未启用本机个人模式");
    const username =
      configuredOwner === undefined
        ? undefined
        : this.username(configuredOwner);
    const { userId, token } = await transaction(this.pool, async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext('team-bootstrap'))",
      );
      // Keep a disabled or ambiguous owner from silently redirecting this machine to another account.
      const candidates = await db.query<{ id: string; disabled: boolean }>(
        "SELECT id,disabled FROM team_users WHERE is_admin AND ($1::text IS NULL OR username=$1) ORDER BY id LIMIT 2 FOR UPDATE",
        [username ?? null],
      );
      let owner = candidates.rows[0];
      if (
        !owner &&
        !this.localOwnerId &&
        !expectedOwner &&
        !(await db.query("SELECT 1 FROM team_users LIMIT 1")).rowCount
      ) {
        const id = randomUUID();
        await db.query(
          "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,$2,'个人工作区','local-only',true)",
          [id, username ?? "personal"],
        );
        owner = { id, disabled: false };
      }
      if (
        !owner ||
        owner.disabled ||
        candidates.rows.length > 1 ||
        (expectedOwner && expectedOwner !== owner.id) ||
        (this.localOwnerId && this.localOwnerId !== owner.id)
      )
        throw new TeamError(
          "FORBIDDEN",
          "无法确定已启用的个人管理员。请在启动配置中核对 INVESTIGATION_PERSONAL_OWNER。",
        );
      if (
        current &&
        (
          await db.query(
            "SELECT 1 FROM team_sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>now()",
            [digest(this.sessionNamespace + current), owner.id],
          )
        ).rowCount
      )
        return { userId: owner.id, token: current };
      return { userId: owner.id, token: await this.issueSession(db, owner.id) };
    });
    this.localOwnerId = userId;
    return token;
  }
  async bootstrap(username: string, displayName: string, password: string) {
    const hash = await passwordHash(password);
    return transaction(this.pool, async (db) => {
      await db.query(
        "SELECT pg_advisory_xact_lock(hashtext('team-bootstrap'))",
      );
      if ((await db.query("SELECT 1 FROM team_users LIMIT 1")).rowCount)
        throw new TeamError("CONFLICT", "管理员已初始化");
      const id = randomUUID();
      await db.query(
        "INSERT INTO team_users(id,username,display_name,password_hash,is_admin) VALUES($1,$2,$3,$4,true)",
        [id, this.username(username), text(displayName, "姓名", 80), hash],
      );
      return id;
    });
  }
  private username(value: unknown) {
    const name = text(value, "账号", 80).toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{2,79}$/.test(name))
      throw new TeamError(
        "INVALID_INPUT",
        "账号使用 3–80 位字母、数字、点、横线或下划线",
      );
    return name;
  }
  async createUser(
    actor: string,
    username: string,
    displayName: string,
    password: string,
  ) {
    await administrator(this.pool, actor);
    const hash = await passwordHash(password);
    return transaction(this.pool, async (db) => {
      await administrator(db, actor);
      const id = randomUUID();
      const result = await db.query(
        "INSERT INTO team_users(id,username,display_name,password_hash) VALUES($1,$2,$3,$4) ON CONFLICT(username) DO NOTHING RETURNING id",
        [id, this.username(username), text(displayName, "姓名", 80), hash],
      );
      if (!result.rowCount) throw new TeamError("CONFLICT", "账号已存在");
      return id;
    });
  }
  async users(actor: string) {
    await administrator(this.pool, actor);
    return (
      await this.pool.query(
        "SELECT id,username,display_name,disabled,is_admin FROM team_users ORDER BY created_at",
      )
    ).rows;
  }
  async disable(actor: string, id: string, disabled: boolean) {
    await administrator(this.pool, actor);
    if (id === actor) throw new TeamError("INVALID_INPUT", "不能停用自己");
    if (typeof disabled !== "boolean")
      throw new TeamError("INVALID_INPUT", "停用状态不合法");
    await transaction(this.pool, async (db) => {
      await administrator(db, actor);
      await db.query("UPDATE team_users SET disabled=$2 WHERE id=$1", [
        uuid(id),
        disabled,
      ]);
      await db.query("DELETE FROM team_sessions WHERE user_id=$1", [id]);
    });
  }
  async login(username: unknown, password: unknown) {
    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      username.length > 80 ||
      password.length > 256
    )
      throw new TeamError("UNAUTHENTICATED", "账号或密码错误");
    const result = await transaction(this.pool, async (db) => {
      const row = (
        await db.query(
          "SELECT * FROM team_users WHERE username=$1 FOR UPDATE",
          [username.trim().toLowerCase()],
        )
      ).rows[0];
      if (row?.locked_until && row.locked_until.getTime() > Date.now())
        return null;
      const valid = await verify(password, row?.password_hash ?? "");
      if (!row || !valid || row.disabled) {
        if (row)
          await db.query(
            "UPDATE team_users SET failed_logins=failed_logins+1,locked_until=CASE WHEN failed_logins>=4 THEN now()+interval '5 minutes' ELSE locked_until END WHERE id=$1",
            [row.id],
          );
        return null;
      }
      await db.query(
        "UPDATE team_users SET failed_logins=0,locked_until=NULL WHERE id=$1",
        [row.id],
      );
      return this.issueSession(db, row.id);
    });
    if (!result)
      throw new TeamError(
        "UNAUTHENTICATED",
        "账号或密码错误，连续失败后请稍后重试",
      );
    return result;
  }
  async authenticate(token: string) {
    if (!/^[0-9a-f]{64}$/.test(token))
      throw new TeamError("UNAUTHENTICATED", "请登录");
    const row = (
      await this.pool.query(
        "SELECT u.id,u.username,u.display_name,u.is_admin FROM team_sessions s JOIN team_users u ON u.id=s.user_id WHERE s.token_hash=$1 AND s.expires_at>now() AND NOT u.disabled",
        [digest(this.sessionNamespace + token)],
      )
    ).rows[0];
    if (!row) throw new TeamError("UNAUTHENTICATED", "登录已失效");
    return row;
  }
  async logout(token: string) {
    await this.pool.query("DELETE FROM team_sessions WHERE token_hash=$1", [
      digest(this.sessionNamespace + token),
    ]);
  }
  async changePassword(actor: string, current: string, next: string) {
    const row = (
      await this.pool.query(
        "SELECT password_hash FROM team_users WHERE id=$1",
        [actor],
      )
    ).rows[0];
    if (
      typeof current !== "string" ||
      current.length > 256 ||
      !row ||
      !(await verify(current, row.password_hash))
    )
      throw new TeamError("UNAUTHENTICATED", "当前密码错误");
    const hash = await passwordHash(next);
    await transaction(this.pool, async (db) => {
      const changed = await db.query(
        "UPDATE team_users SET password_hash=$2 WHERE id=$1 AND password_hash=$3",
        [actor, hash, row.password_hash],
      );
      if (!changed.rowCount) throw new TeamError("CONFLICT", "密码已更新");
      await db.query("DELETE FROM team_sessions WHERE user_id=$1", [actor]);
    });
  }
}
