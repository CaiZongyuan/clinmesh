CREATE TABLE prescription_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  prescription_id TEXT NOT NULL,
  case_id TEXT NOT NULL,
  prescription_number TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('draft', 'signed', 'paid', 'dispensed', 'withdrawn', 'returned')),
  version INTEGER NOT NULL CHECK (version > 0),
  authored_by TEXT NOT NULL,
  authored_at TEXT NOT NULL,
  signed_at TEXT,
  PRIMARY KEY (workspace_id, epoch, prescription_id),
  UNIQUE (workspace_id, epoch, prescription_number),
  FOREIGN KEY (workspace_id, epoch, case_id)
    REFERENCES outpatient_case (workspace_id, epoch, case_id) ON DELETE RESTRICT
) STRICT;
INSERT INTO prescription_next
SELECT p.workspace_id, p.epoch, p.prescription_id, p.case_id, p.prescription_number,
  CASE WHEN EXISTS (
    SELECT 1 FROM prescription_withdrawal w
    WHERE w.workspace_id = p.workspace_id AND w.epoch = p.epoch AND w.prescription_id = p.prescription_id
  ) THEN 'withdrawn' ELSE p.status END,
  p.version, p.authored_by, p.authored_at, p.signed_at
FROM prescription p;
DROP TABLE prescription;
ALTER TABLE prescription_next RENAME TO prescription;
CREATE UNIQUE INDEX prescription_active_case_idx ON prescription (workspace_id, epoch, case_id)
  WHERE status NOT IN ('withdrawn', 'returned');
UPDATE outpatient_case
SET prescription_id = NULL
WHERE EXISTS (
  SELECT 1 FROM prescription p
  WHERE p.workspace_id = outpatient_case.workspace_id AND p.epoch = outpatient_case.epoch
    AND p.case_id = outpatient_case.case_id AND p.prescription_id = outpatient_case.prescription_id
    AND p.status = 'withdrawn'
);

CREATE TABLE prescription_review_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  review_id TEXT NOT NULL,
  prescription_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('approved', 'returned')),
  note TEXT NOT NULL,
  reviewed_by TEXT NOT NULL,
  reviewed_at TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, review_id),
  UNIQUE (workspace_id, epoch, prescription_id),
  CHECK (status != 'returned' OR length(trim(note)) > 0),
  FOREIGN KEY (workspace_id, epoch, prescription_id)
    REFERENCES prescription (workspace_id, epoch, prescription_id) ON DELETE RESTRICT
) STRICT;
INSERT INTO prescription_review_next SELECT * FROM prescription_review;
DROP TABLE prescription_review;
ALTER TABLE prescription_review_next RENAME TO prescription_review;
CREATE INDEX prescription_review_queue_idx ON prescription_review (workspace_id, epoch, reviewed_at, prescription_id);

CREATE TABLE inpatient_order_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  order_id TEXT NOT NULL,
  admission_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('medication', 'service')),
  duration TEXT NOT NULL CHECK (duration IN ('long', 'temporary')),
  catalog_item_id TEXT NOT NULL,
  catalog_version INTEGER NOT NULL CHECK (catalog_version > 0),
  display TEXT NOT NULL,
  dose_text TEXT NOT NULL,
  dose_quantity INTEGER NOT NULL CHECK (dose_quantity > 0),
  unit TEXT NOT NULL,
  frequency_code TEXT NOT NULL CHECK (frequency_code IN ('QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE')),
  route_code TEXT CHECK (route_code IN ('PO', 'IVGTT', 'IV', 'IM', 'IH', 'SL', 'TOP', 'INH')),
  price_fen INTEGER NOT NULL CHECK (price_fen >= 0),
  state TEXT NOT NULL CHECK (state IN ('signed', 'verified', 'stop-requested', 'stopped', 'completed', 'returned')),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  organization_id TEXT NOT NULL,
  signed_at TEXT NOT NULL,
  signed_by TEXT NOT NULL,
  verified_at TEXT,
  stopped_at TEXT,
  coverage_json TEXT CHECK (coverage_json IS NULL OR json_valid(coverage_json)),
  CHECK ((kind = 'medication' AND route_code IS NOT NULL) OR (kind = 'service' AND route_code IS NULL)),
  PRIMARY KEY (workspace_id, epoch, order_id),
  FOREIGN KEY (workspace_id, epoch, admission_id)
    REFERENCES inpatient_admission (workspace_id, epoch, admission_id) ON DELETE RESTRICT
) STRICT;
INSERT INTO inpatient_order_next SELECT * FROM inpatient_order;
DROP TABLE inpatient_order;
ALTER TABLE inpatient_order_next RENAME TO inpatient_order;
CREATE INDEX inpatient_order_admission ON inpatient_order (workspace_id, epoch, admission_id, state);
CREATE UNIQUE INDEX inpatient_order_admission_identity ON inpatient_order (workspace_id, epoch, admission_id, order_id);

CREATE TABLE inpatient_order_verification_next (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  order_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('verify', 'verify-stop', 'return', 'dispense-return')),
  order_version INTEGER NOT NULL CHECK (order_version > 0),
  actor_id TEXT NOT NULL,
  practitioner_role_id TEXT NOT NULL,
  virtual_time TEXT NOT NULL,
  reason TEXT,
  PRIMARY KEY (workspace_id, epoch, order_id, kind),
  CHECK (kind NOT IN ('return', 'dispense-return') OR (reason IS NOT NULL AND length(trim(reason)) > 0)),
  FOREIGN KEY (workspace_id, epoch, order_id)
    REFERENCES inpatient_order (workspace_id, epoch, order_id) ON DELETE RESTRICT
) STRICT;
INSERT INTO inpatient_order_verification_next SELECT *, NULL FROM inpatient_order_verification;
DROP TABLE inpatient_order_verification;
ALTER TABLE inpatient_order_verification_next RENAME TO inpatient_order_verification;
