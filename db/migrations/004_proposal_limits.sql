-- Count the UTF-8 bytes of all user-supplied text, including the original
-- off-chain title. BLOB length includes text after embedded NULs.
ALTER TABLE proposal_submissions ADD COLUMN preparation_bytes INTEGER
  GENERATED ALWAYS AS (
    length(CAST(title AS BLOB)) + length(CAST(name AS BLOB)) +
    length(CAST(url AS BLOB)) + length(CAST(payment_address AS BLOB)) +
    length(CAST(data_hex AS BLOB))
  ) VIRTUAL;

-- Charging an unsubmitted row until Core accepts it prevents a txid alone
-- from freeing a slot. The partial index excludes paid, submitted history.
CREATE INDEX idx_proposal_unsubmitted
  ON proposal_submissions(user_id, preparation_bytes)
  WHERE status <> 'submitted';

CREATE INDEX idx_proposal_expiry ON proposal_submissions(end_epoch)
  WHERE status = 'prepared' AND collateral_txid IS NULL;

-- The dashboard reads one page and shows only work in progress.
CREATE INDEX idx_proposal_page ON proposal_submissions(
  user_id, (status IN ('prepared','awaiting_collateral')) DESC,
  updated_at DESC, id DESC
);
