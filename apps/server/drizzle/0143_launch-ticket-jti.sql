CREATE TABLE launch_ticket_jti (
  issuer TEXT NOT NULL,
  jti TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT NOT NULL,
  PRIMARY KEY (issuer, jti)
) STRICT;

CREATE INDEX launch_ticket_jti_expires_idx
  ON launch_ticket_jti (expires_at);
