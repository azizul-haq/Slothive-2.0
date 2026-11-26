-- Migration 10: Activity Log Tamper-Evident Hash Chain
--
-- NOTE: This mechanism is tamper-EVIDENT, not tamper-proof. A privileged DBA with direct
-- SQL access could theoretically rewrite historical rows and recalculate the chain.
-- Periodically anchoring or storing the head hash in an external, immutable location
-- (e.g., remote ledger, secure object storage) is recommended for production environments.

ALTER TABLE activity_log ADD (
  prev_hash   VARCHAR2(64),
  row_hash    VARCHAR2(64),
  chain_seq   NUMBER(10)
);

CREATE INDEX idx_activity_chain_seq ON activity_log(chain_seq);

CREATE TABLE audit_chain_head (
  id          NUMBER(1)     NOT NULL,
  last_hash   VARCHAR2(64)  NOT NULL,
  last_seq    NUMBER(10)    DEFAULT 0 NOT NULL,
  updated_at  TIMESTAMP     DEFAULT SYSTIMESTAMP NOT NULL,
  CONSTRAINT pk_audit_chain_head PRIMARY KEY (id),
  CONSTRAINT chk_audit_chain_head_id CHECK (id = 1)
);

INSERT INTO audit_chain_head (id, last_hash, last_seq)
VALUES (1, '0000000000000000000000000000000000000000000000000000000000000000', 0);

COMMIT;
