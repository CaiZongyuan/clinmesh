ALTER TABLE registration
  ADD COLUMN intake_source TEXT NOT NULL DEFAULT 'registrar'
  CHECK (intake_source IN ('registrar', 'direct-intake', 'external-sync', 'return-window'));

CREATE TABLE outpatient_investigation_billing_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  request_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  payment_policy TEXT NOT NULL CHECK (payment_policy IN ('legacy-unbilled', 'prepaid-v1', 'external-v1', 'waived-v1')),
  charge_item_id TEXT,
  price_json TEXT CHECK (price_json IS NULL OR json_valid(price_json)),
  released_at TEXT,
  release_json TEXT CHECK (release_json IS NULL OR json_valid(release_json)),
  PRIMARY KEY (workspace_id, epoch, request_id),
  UNIQUE (workspace_id, epoch, charge_item_id),
  FOREIGN KEY (workspace_id, epoch, request_id)
    REFERENCES laboratory_request (workspace_id, epoch, request_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, case_id)
    REFERENCES outpatient_case (workspace_id, epoch, case_id) ON DELETE RESTRICT,
  FOREIGN KEY (workspace_id, epoch, charge_item_id)
    REFERENCES charge_record (workspace_id, epoch, charge_item_id) ON DELETE RESTRICT,
  CHECK (
    (payment_policy = 'legacy-unbilled' AND charge_item_id IS NULL AND price_json IS NULL
      AND released_at IS NULL AND release_json IS NULL)
    OR (payment_policy = 'prepaid-v1' AND charge_item_id IS NOT NULL AND price_json IS NOT NULL)
    OR (payment_policy IN ('external-v1', 'waived-v1') AND charge_item_id IS NULL AND price_json IS NULL)
  ),
  CHECK ((released_at IS NULL AND release_json IS NULL) OR (released_at IS NOT NULL AND release_json IS NOT NULL))
) STRICT;

INSERT INTO outpatient_investigation_billing_next (
  workspace_id,
  epoch,
  request_id,
  case_id,
  payment_policy,
  charge_item_id,
  price_json,
  released_at,
  release_json
)
SELECT
  workspace_id,
  epoch,
  request_id,
  case_id,
  payment_policy,
  charge_item_id,
  price_json,
  released_at,
  release_json
FROM outpatient_investigation_billing;

DROP TABLE outpatient_investigation_billing;
ALTER TABLE outpatient_investigation_billing_next RENAME TO outpatient_investigation_billing;
