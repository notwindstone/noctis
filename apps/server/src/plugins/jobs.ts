import type { Database } from "../db";

export interface JobInput {
  key: string;
  bucket: string;
  priority?: number;
  attempts?: number;
  origin?: string;
  due?: number;
  completed?: number;
}

export interface GroupSchedule {
  preferredBucket?: string;
  indexSuffix: string;
  updateOrigin: string;
  refresh: "index" | "item" | null;
}

export interface Job {
  rescan: boolean;
  origin: string | null;
  key: string;
  lease: string;
  priority: number;
  attempts: number;
  bucket: string;
}

export class PluginJobs {
  constructor(
    private readonly sql: Database,
    private readonly plugin: string,
  ) {}

  async enqueue(items: JobInput[], force = false) {
    if (items.length === 0) return;
    const now = Date.now();
    const rows = [...new Map(items.map(item => [item.key, item])).values()].map(item => ({
      key: item.key,
      bucket: item.bucket,
      priority: item.priority ?? 0,
      attempts: item.attempts ?? 0,
      origin: item.origin ?? null,
      due: item.due ?? now,
      completed: item.completed ?? null,
    }));
    await this.sql`INSERT INTO plugin_jobs AS j (plugin,key,bucket,priority,attempts,origin,due,completed)
      SELECT ${this.plugin},key,bucket,priority,attempts,origin,due,completed
      FROM jsonb_to_recordset((${JSON.stringify(rows)}::text)::jsonb)
        AS input(key text,bucket text,priority int,attempts int,origin text,due bigint,completed bigint)
      ORDER BY key
      ON CONFLICT(plugin,key) DO UPDATE SET priority=greatest(j.priority,EXCLUDED.priority),
        due=CASE WHEN ${force} THEN EXCLUDED.due ELSE j.due END,
        failed=CASE WHEN ${force} THEN false ELSE j.failed END,
        attempts=CASE WHEN ${force} THEN 0 ELSE j.attempts END,
        completed=CASE WHEN ${force} THEN NULL ELSE j.completed END
      WHERE j.lease IS NULL AND (${force} OR (j.completed IS NULL AND j.priority < EXCLUDED.priority))`;
  }

  async claim(
    minPriority = 0,
    leaseMs = 120_000,
    preferBackground = false,
    schedule?: GroupSchedule,
  ): Promise<Job | undefined> {
    const now = Date.now();
    return this.sql.begin(async tx => {
      // Skip the bucket scan when the worker only polls for interactive jobs.
      const policy = minPriority === 0 ? schedule : undefined;
      const groups = policy
        ? tx`
        LEFT JOIN (
          SELECT bucket, max(completed) AS latest,
            bool_or((right(key, char_length(${policy.indexSuffix}::text))=${policy.indexSuffix})) AS indexed
          FROM plugin_jobs WHERE plugin=${this.plugin} AND completed IS NOT NULL GROUP BY bucket
        ) progress ON progress.bucket=j.bucket
      `
        : tx``;
      const order = policy
        ? tx`
        CASE
          WHEN j.completed IS NULL AND j.origin=${policy.updateOrigin} THEN 0
          WHEN j.completed IS NOT NULL AND (right(j.key, char_length(${policy.indexSuffix}::text))=${policy.indexSuffix})=${policy.refresh === "index"}
            AND ${policy.refresh !== null} THEN 1
          WHEN j.completed IS NULL AND j.bucket=${policy.preferredBucket ?? null} THEN 2
          WHEN j.completed IS NULL AND progress.indexed THEN 3
          WHEN j.completed IS NULL AND progress.latest IS NOT NULL THEN 4
          WHEN j.completed IS NOT NULL AND (right(j.key, char_length(${policy.indexSuffix}::text))=${policy.indexSuffix}) THEN 5
          WHEN j.completed IS NOT NULL THEN 7
          ELSE 6
        END,
        CASE WHEN j.completed IS NULL THEN progress.latest END DESC NULLS LAST,
        CASE WHEN j.completed IS NOT NULL THEN j.due END,
      `
        : tx``;
      const [job] = await tx<Job[]>`WITH candidate AS (
        SELECT j.key FROM plugin_jobs j LEFT JOIN plugin_job_groups g USING(plugin,bucket)
        ${groups}
        WHERE j.plugin=${this.plugin} AND NOT j.failed AND j.due<=${now}
          AND j.priority>=${minPriority} AND (j.lease IS NULL OR j.expires<=${now})
        ORDER BY (${preferBackground} AND j.priority=0) DESC, j.priority DESC, ${order} g.served ASC NULLS FIRST, j.due, j.key
        LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
        UPDATE plugin_jobs j SET lease=gen_random_uuid(),expires=${now + leaseMs}
        FROM candidate WHERE j.plugin=${this.plugin} AND j.key=candidate.key
        RETURNING j.key,j.bucket,j.origin,j.lease,j.priority,j.attempts,(j.completed IS NOT NULL) AS rescan`;
      if (job)
        await tx`INSERT INTO plugin_job_groups VALUES (${this.plugin},${job.bucket},${now})
        ON CONFLICT(plugin,bucket) DO UPDATE SET served=EXCLUDED.served`;
      return job;
    });
  }

  async renew(job: Job, leaseMs = 120_000): Promise<boolean> {
    const rows =
      await this.sql`UPDATE plugin_jobs SET expires=${Date.now() + leaseMs} WHERE plugin=${this.plugin}
      AND key=${job.key} AND lease=${job.lease}::uuid AND expires>${Date.now()} RETURNING key`;
    return rows.length === 1;
  }

  async finish(job: Job, processed: number, rescanAt: number) {
    await this.sql`UPDATE plugin_jobs SET lease=NULL, expires=NULL, priority=0, attempts=0,
      due=${rescanAt},completed=${Date.now()},processed=processed+${processed},error=NULL,origin=CASE WHEN origin='migration' THEN 'rescan' ELSE origin END
      WHERE plugin=${this.plugin} AND key=${job.key} AND lease=${job.lease}::uuid`;
  }

  async release(job: Job, failure?: { message: string; retryAt?: number }) {
    await this.sql`UPDATE plugin_jobs SET lease=NULL,expires=NULL,attempts=attempts+${failure ? 1 : 0},
      failed=${Boolean(failure && !failure.retryAt)},error=${failure?.message ?? null},due=${failure?.retryAt ?? Date.now()}
      WHERE plugin=${this.plugin} AND key=${job.key} AND lease=${job.lease}::uuid`;
  }

  async pending(keys: string[]) {
    if (keys.length === 0) return false;
    const [row] =
      await this.sql`SELECT 1 FROM plugin_jobs WHERE plugin=${this.plugin} AND key=ANY(${this.sql.array(keys, "text")})
      AND NOT failed AND (completed IS NULL OR lease IS NOT NULL) LIMIT 1`;
    return Boolean(row);
  }

  async status() {
    const [summary] =
      await this.sql`SELECT count(*) FILTER(WHERE completed IS NULL AND NOT failed)::int AS queued,
      count(*) FILTER(WHERE completed IS NOT NULL)::int AS visited,
      count(*) FILTER(WHERE failed)::int AS failed,
      count(*) FILTER(WHERE origin IS DISTINCT FROM 'migration' AND completed>=${Date.now() - 3_600_000})::int AS "pagesLastHour",
      count(*) FILTER(WHERE lease IS NOT NULL)::int AS running,
      count(*) FILTER(WHERE error IS NOT NULL AND NOT failed)::int AS retrying,
      COALESCE(sum(processed),0)::int AS processed, (max(completed) FILTER(WHERE origin IS DISTINCT FROM 'migration'))::float8 AS "lastSuccess"
      FROM plugin_jobs WHERE plugin=${this.plugin}`;
    const failures =
      await this.sql`SELECT key,error,attempts,failed,due::float8 AS due FROM plugin_jobs
      WHERE plugin=${this.plugin} AND error IS NOT NULL ORDER BY due DESC LIMIT 10`;
    const recent = await this.sql`SELECT key,origin,completed::float8 AS completed FROM plugin_jobs
      WHERE plugin=${this.plugin} AND completed IS NOT NULL AND origin IS DISTINCT FROM 'migration' ORDER BY completed DESC LIMIT 10`;
    return { ...summary, failures, recent };
  }
}
