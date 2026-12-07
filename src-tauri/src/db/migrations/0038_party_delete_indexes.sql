-- ============================================================================
-- 0038_party_delete_indexes.sql —— 软删档案不再占用证号/电话唯一位
--
-- `party_delete` 落地软删（置 `party.deleted_at`）后，`idx_party_fp` 与
-- `uk_party_phone` 仍连同已删行一起判唯一：删掉一张错录档案，拿同一个证号或手机号
-- 重新建档会撞 `UNIQUE constraint failed`，报出来是裸 SQLite 错而不是人话——
-- 等于「删除」只对没有下家的人生效，恰恰是错录档案最需要重建的情形。
-- 应用层的占用检查（`save_party` / `phone_holder`）本来就带 `deleted_at IS NULL`，
-- 索引与之对齐即可，业务口径不变：活档之间仍然一人一档。
--
-- 两张都是纯索引重建，不动表、不动行，无需 foreign_keys=OFF。
-- ============================================================================

DROP INDEX IF EXISTS idx_party_fp;
CREATE UNIQUE INDEX IF NOT EXISTS idx_party_fp
    ON party(id_card_no_fp) WHERE id_card_no_fp IS NOT NULL AND deleted_at IS NULL;

DROP INDEX IF EXISTS uk_party_phone;
CREATE UNIQUE INDEX IF NOT EXISTS uk_party_phone
    ON party(phone_enc) WHERE phone_enc IS NOT NULL AND deleted_at IS NULL;
