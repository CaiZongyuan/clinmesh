CREATE TABLE new_examination_request_detail (
  workspace_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  request_id TEXT NOT NULL,
  exam_code TEXT NOT NULL CHECK (exam_code IN ('ecg-12-lead', 'tte', 'thyroid-neck-ultrasound')),
  indication TEXT NOT NULL,
  PRIMARY KEY (workspace_id, epoch, request_id),
  FOREIGN KEY (workspace_id, epoch, request_id)
    REFERENCES laboratory_request (workspace_id, epoch, request_id) ON DELETE RESTRICT
) STRICT;

INSERT INTO new_examination_request_detail (workspace_id, epoch, request_id, exam_code, indication)
SELECT workspace_id, epoch, request_id, exam_code, indication FROM examination_request_detail;

DROP TABLE examination_request_detail;
ALTER TABLE new_examination_request_detail RENAME TO examination_request_detail;
