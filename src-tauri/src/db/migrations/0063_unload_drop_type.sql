-- ============================================================================
-- 0063_unload_drop_type.sql —— 卸货单价不再区分「人工 / 机械」卸货方式
--
-- 业务口径变化：现场只关心「谁负责卸货」（卸货人/班组），不记录也不按人工/机械区分取价。
-- 因此 unload_rate 去掉 unload_type 列：同一品种下，「通用价」只按品种唯一，
-- 「工人专属价」按品种 + 工人唯一；取价顺序仍为 授权改价 → 工人专属价 → 品种通用价 → 站点默认价。
--
-- 历史记录表 unload_record.unload_type 值域保持不变（unset / manual / machine / self）：
-- 新登记一律写 manual（工人/班组）或 self（农户自理）；machine 仅为兼容历史行保留。
--
-- 为什么必须重建表：unload_rate.unload_type 是 NOT NULL 且有 CHECK 约束，SQLite 不能 ALTER。
-- 走"建新表→搬数据→删旧表→改名→重建索引"。unload_record.rate_id 外键指向本表，
-- 故本脚本必须列在 migrate.rs 的 FK_OFF_MIGRATIONS 中（见 0024/0047 的头注）。
--
-- 旧数据兼容：同一品种 + 同一工人在旧口径下可能同时启用了「人工」「机械」两档单价。
-- 合并时只保留一档（优先 manual，其次 id 小者），其余降为停用；**不删行**，
-- 以免 UNLOAD_RECORD.rate_id 出现悬挂引用。
-- ============================================================================

-- 1) 旧口径重复启用行降级为停用（保留 id 与行）
UPDATE unload_rate
SET enabled = 0
WHERE enabled = 1
  AND id <> (
      SELECT x.id FROM unload_rate x
      WHERE x.station_id = unload_rate.station_id
        AND x.variety_id = unload_rate.variety_id
        AND x.worker_id IS unload_rate.worker_id
        AND x.enabled = 1
      ORDER BY CASE x.unload_type WHEN 'manual' THEN 0 ELSE 1 END, x.id
      LIMIT 1
  );

-- 2) 新表：列与约束与 0060 相同，仅去掉 unload_type
CREATE TABLE unload_rate_new (
    id                INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    station_id        INTEGER NOT NULL REFERENCES station(id),
    variety_id        INTEGER NOT NULL REFERENCES grain_variety(id),
    worker_id         INTEGER REFERENCES unload_worker(id),
    rate_fen_per_ton  INTEGER NOT NULL CHECK (rate_fen_per_ton > 0),
    weight_basis      TEXT NOT NULL CHECK (weight_basis IN ('net', 'settlement')),
    enabled           INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    remark            TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);

-- 3) 整表搬运（显式列名）
INSERT INTO unload_rate_new (id, station_id, variety_id, worker_id, rate_fen_per_ton, weight_basis,
       enabled, remark, created_at, updated_at)
SELECT id, station_id, variety_id, worker_id, rate_fen_per_ton, weight_basis,
       enabled, remark, created_at, updated_at
FROM unload_rate;

-- 4) 旧表连同索引一起退场
DROP INDEX IF EXISTS uk_unload_rate_general;
DROP INDEX IF EXISTS uk_unload_rate_worker;
DROP INDEX IF EXISTS idx_unload_rate_lookup;
DROP TABLE unload_rate;

-- 5) 改名接管
ALTER TABLE unload_rate_new RENAME TO unload_rate;

-- 6) 重建索引：通用价按品种唯一，工人价按品种 + 工人唯一
CREATE UNIQUE INDEX uk_unload_rate_general
ON unload_rate(station_id, variety_id)
WHERE enabled = 1 AND worker_id IS NULL;

CREATE UNIQUE INDEX uk_unload_rate_worker
ON unload_rate(station_id, variety_id, worker_id)
WHERE enabled = 1 AND worker_id IS NOT NULL;

CREATE INDEX idx_unload_rate_lookup
ON unload_rate(station_id, enabled, variety_id, worker_id);
