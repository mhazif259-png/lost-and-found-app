'use strict';

/**
 * Photo Proof for completed handovers.
 *
 * Stores a privately re-encoded photo (outside the public folder) that the
 * authorized recipient uploads after a handover is completed. Each proof is
 * linked to its handover and claim in PostgreSQL.
 */
exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE handover_photo_proofs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      handover_id uuid NOT NULL REFERENCES handovers(id) ON DELETE CASCADE,
      claim_id uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
      uploader_id uuid NOT NULL REFERENCES users(id) ON DELETE SET NULL,
      storage_key text NOT NULL UNIQUE,
      original_name text,
      mime text NOT NULL,
      bytes integer NOT NULL,
      width integer,
      height integer,
      sha256 text,
      submitted_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX handover_photo_proofs_handover_idx ON handover_photo_proofs (handover_id);
    CREATE INDEX handover_photo_proofs_claim_idx ON handover_photo_proofs (claim_id);
  `);

  pgm.sql(`
    ALTER TABLE handovers
      ADD COLUMN IF NOT EXISTS photo_proof_submitted_at timestamptz;
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE handovers DROP COLUMN IF EXISTS photo_proof_submitted_at;
    DROP TABLE IF EXISTS handover_photo_proofs;
  `);
};
