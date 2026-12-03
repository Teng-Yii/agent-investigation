import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Pool } from "pg";
import { repositoryName } from "../sources/repository-name.js";
import { validateRepositoryConfig } from "../sources/repository-policy.js";
import { resolveRepositoryWorktree } from "../sources/repository.js";
import { SourceService } from "../sources/service.js";
import { access, administrator, TeamDirectory } from "../team/access.js";
import { transaction } from "../team/db.js";
import { TeamError, text, uuid } from "../team/errors.js";

export async function createPersonalProject(
  pool: Pool,
  actor: string,
  input: Record<string, unknown>,
) {
  return transaction(pool, async (db) => {
    // Serialize creations by this administrator, including retries and permission changes.
    await administrator(db, actor, true);
    const name = text(input.name, "项目名称", 120);
    if (/[\p{Cc}\u2028\u2029]/u.test(name))
      throw new TeamError("INVALID_INPUT", "项目名称须为单行文本");
    const requestKey = uuid(input.requestKey);
    const repository =
      input.repository === undefined
        ? undefined
        : text(input.repository, "代码仓库", 2048);
    const hash = createHash("sha256")
      .update(JSON.stringify([name, repository]))
      .digest("hex");
    const existing = (
      await db.query(
        "SELECT project_id,request_hash,repository_source_id FROM personal_project_requests WHERE actor_id=$1 AND request_key=$2",
        [actor, requestKey],
      )
    ).rows[0];
    if (existing) {
      const role = await access(db, actor, existing.project_id);
      if (existing.request_hash !== hash)
        throw new TeamError(
          "CONFLICT",
          "此创建请求已用于其他项目内容，请重新提交",
        );
      return {
        id: existing.project_id,
        name,
        role,
        ...(existing.repository_source_id
          ? { repositorySourceId: existing.repository_source_id }
          : {}),
      };
    }
    let location = repository;
    if (location) {
      try {
        if (isAbsolute(location))
          location = await resolveRepositoryWorktree(location);
        else {
          validateRepositoryConfig({ kind: "repository", location });
          if (new URL(location).protocol !== "https:") throw Error();
        }
      } catch {
        throw new TeamError(
          "INVALID_INPUT",
          "请输入可访问的本机 Git 工作树根目录，或不含凭据和查询参数的 HTTPS 仓库地址",
        );
      }
    }
    const id = await new TeamDirectory(pool).createProject(actor, name, db);
    const source = location
      ? await new SourceService(pool).save(
          actor,
          id,
          {
            name: repositoryName(location) || "项目代码仓库",
            environment: "local",
            enabled: true,
            config: { kind: "repository", location },
          },
          db,
        )
      : undefined;
    await db.query(
      "INSERT INTO personal_project_requests(actor_id,request_key,request_hash,project_id,repository_source_id) VALUES($1,$2,$3,$4,$5)",
      [actor, requestKey, hash, id, source?.id ?? null],
    );
    return {
      id,
      name,
      role: "admin",
      ...(source ? { repositorySourceId: source.id } : {}),
    };
  });
}
