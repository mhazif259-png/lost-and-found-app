'use strict';

/**
 * Reactions (Like / Dislike) on item reports.
 *
 * One reaction per user per item, stored in PostgreSQL.
 * Changing a reaction updates the same row (no duplicates).
 * This is the single reaction system for the app.
 */
exports.up = (pgm) => {
  pgm.sql(`
    CREATE TABLE item_reactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      reaction text NOT NULL CHECK (reaction IN ('like', 'dislike')),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (item_id, user_id)
    );
    CREATE INDEX item_reactions_item_idx ON item_reactions (item_id);
    CREATE INDEX item_reactions_user_idx ON item_reactions (user_id);
  `);
};

exports.down = (pgm) => {
  pgm.sql('DROP TABLE IF EXISTS item_reactions;');
};
