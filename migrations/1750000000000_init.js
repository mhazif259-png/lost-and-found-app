'use strict';

/**
 * Initial database schema for the Lost & Found platform.
 * Run with: npm run migrate up
 */
exports.up = (pgm) => {
  pgm.sql('CREATE EXTENSION IF NOT EXISTS pgcrypto;');
  pgm.sql('CREATE EXTENSION IF NOT EXISTS pg_trgm;');

  pgm.sql(`
    CREATE TABLE organizations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL UNIQUE,
      kind text NOT NULL DEFAULT 'other'
        CHECK (kind IN ('college', 'company', 'campus', 'public', 'other')),
      city text,
      domain text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  pgm.sql(`
    CREATE TABLE users (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      email text NOT NULL,
      password_hash text NOT NULL,
      full_name text NOT NULL,
      phone text,
      city text,
      org_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
      email_verified_at timestamptz,
      status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'suspended', 'deleted')),
      notification_prefs jsonb NOT NULL DEFAULT
        '{"matches":true,"claims":true,"status":true,"handovers":true,"email":false}'::jsonb,
      last_login_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    );
    CREATE UNIQUE INDEX users_email_lower_idx ON users (lower(email));
  `);

  pgm.sql(`
    CREATE TABLE roles (
      id serial PRIMARY KEY,
      key text NOT NULL UNIQUE,
      label text NOT NULL
    );
    INSERT INTO roles (key, label) VALUES
      ('user', 'User'),
      ('finder', 'Finder'),
      ('administrator', 'Administrator'),
      ('org_staff', 'Organization staff');
  `);

  pgm.sql(`
    CREATE TABLE user_roles (
      id bigserial PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      role_id integer NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (user_id, role_id)
    );
    CREATE INDEX user_roles_user_idx ON user_roles (user_id);
  `);

  pgm.sql(`
    CREATE TABLE items (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      kind text NOT NULL CHECK (kind IN ('lost', 'found')),
      reporter_id uuid REFERENCES users(id) ON DELETE SET NULL,
      org_id uuid REFERENCES organizations(id) ON DELETE SET NULL,
      name text NOT NULL,
      category text NOT NULL DEFAULT 'Other',
      brand text,
      color text,
      description text NOT NULL,
      location_text text,
      lat double precision,
      lng double precision,
      occurred_at timestamptz NOT NULL DEFAULT now(),
      storage_location text,
      status text NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'matched', 'claimed', 'returned', 'archived')),
      verification_question text,
      verification_answer_hash text,
      is_sample boolean NOT NULL DEFAULT false,
      view_count integer NOT NULL DEFAULT 0,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      deleted_at timestamptz
    );
    CREATE INDEX items_kind_status_idx ON items (kind, status);
    CREATE INDEX items_reporter_idx ON items (reporter_id);
    CREATE INDEX items_org_idx ON items (org_id);
    CREATE INDEX items_created_idx ON items (created_at DESC);
    CREATE INDEX items_name_trgm_idx ON items USING gin (lower(name) gin_trgm_ops);
    CREATE INDEX items_desc_trgm_idx ON items USING gin (lower(description) gin_trgm_ops);
  `);

  pgm.sql(`
    CREATE TABLE item_images (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      uploader_id uuid REFERENCES users(id) ON DELETE SET NULL,
      storage_key text NOT NULL UNIQUE,
      original_name text,
      mime text NOT NULL,
      bytes integer NOT NULL,
      width integer,
      height integer,
      sha256 text,
      phash text,
      is_private boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX item_images_item_idx ON item_images (item_id);
  `);

  pgm.sql(`
    CREATE TABLE claims (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      item_id uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      claimant_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      answer_hash text,
      answer_matched boolean,
      evidence text,
      status text NOT NULL DEFAULT 'submitted'
        CHECK (status IN ('submitted', 'approved', 'rejected', 'cancelled', 'completed')),
      reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
      reviewed_at timestamptz,
      decision_note text,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      UNIQUE (item_id, claimant_id)
    );
    CREATE INDEX claims_item_idx ON claims (item_id);
    CREATE INDEX claims_claimant_idx ON claims (claimant_id);
    CREATE INDEX claims_status_idx ON claims (status);
  `);

  pgm.sql(`
    CREATE TABLE handovers (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      claim_id uuid NOT NULL UNIQUE REFERENCES claims(id) ON DELETE CASCADE,
      item_id uuid NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      code_hash text NOT NULL,
      code_enc text NOT NULL,
      scheduled_at timestamptz,
      location text,
      completed_at timestamptz,
      completed_by uuid REFERENCES users(id) ON DELETE SET NULL,
      notes text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `);

  pgm.sql(`
    CREATE TABLE otp_codes (
      id bigserial PRIMARY KEY,
      email text NOT NULL,
      user_id uuid REFERENCES users(id) ON DELETE CASCADE,
      purpose text NOT NULL CHECK (purpose IN ('register', 'reset', 'login')),
      code_hash text NOT NULL,
      expires_at timestamptz NOT NULL,
      attempts integer NOT NULL DEFAULT 0,
      max_attempts integer NOT NULL DEFAULT 5,
      consumed_at timestamptz,
      ip inet,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX otp_email_purpose_idx ON otp_codes (lower(email), purpose, created_at DESC);
  `);

  pgm.sql(`
    CREATE TABLE notifications (
      id bigserial PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type text NOT NULL,
      title text NOT NULL,
      body text,
      link text,
      data jsonb NOT NULL DEFAULT '{}'::jsonb,
      read_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
  `);

  pgm.sql(`
    CREATE TABLE messages (
      id bigserial PRIMARY KEY,
      claim_id uuid NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
      sender_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX messages_claim_idx ON messages (claim_id, created_at);
  `);

  pgm.sql(`
    CREATE TABLE audit_logs (
      id bigserial PRIMARY KEY,
      actor_id uuid REFERENCES users(id) ON DELETE SET NULL,
      action text NOT NULL,
      entity_type text,
      entity_id text,
      ip inet,
      user_agent text,
      meta jsonb NOT NULL DEFAULT '{}'::jsonb,
      created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);
    CREATE INDEX audit_logs_actor_idx ON audit_logs (actor_id);
  `);

  // Session store for express-session / connect-pg-simple.
  pgm.sql(`
    CREATE TABLE sessions (
      sid varchar NOT NULL COLLATE "default",
      sess json NOT NULL,
      expire timestamp(6) NOT NULL,
      CONSTRAINT sessions_pkey PRIMARY KEY (sid)
    );
    CREATE INDEX sessions_expire_idx ON sessions (expire);
  `);

  // Keep the three demo cards that existed in the old app, clearly marked.
  pgm.sql(`
    INSERT INTO items (id, kind, name, category, brand, color, description, location_text,
                       occurred_at, storage_location, status, verification_question, is_sample)
    VALUES
      ('00000000-0000-4000-8000-000000000001', 'found', 'Black leather wallet', 'Wallet',
       'Hidesign', 'black', 'Bi-fold leather wallet found near the library steps.',
       'Central Library, Indiranagar', now() - interval '1 day', 'Library help desk', 'active',
       'What is inside the coin pocket?', true),
      ('00000000-0000-4000-8000-000000000002', 'found', 'Blue water bottle', 'Other',
       'Milton', 'blue', 'Steel bottle with a dented base.',
       'Cubbon Park gate 2', now() - interval '1 day', 'Security office', 'active',
       'What sticker is on the bottle?', true),
      ('00000000-0000-4000-8000-000000000003', 'found', 'Silver laptop charger', 'Electronics',
       'Dell', 'silver', '65W charger with a velcro cable tie.',
       'MG Road metro station', now() - interval '1 day', 'Station control room', 'active',
       'What is written on the velcro tie?', true);
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    DROP TABLE IF EXISTS sessions;
    DROP TABLE IF EXISTS audit_logs;
    DROP TABLE IF EXISTS messages;
    DROP TABLE IF EXISTS notifications;
    DROP TABLE IF EXISTS otp_codes;
    DROP TABLE IF EXISTS handovers;
    DROP TABLE IF EXISTS claims;
    DROP TABLE IF EXISTS item_images;
    DROP TABLE IF EXISTS items;
    DROP TABLE IF EXISTS user_roles;
    DROP TABLE IF EXISTS roles;
    DROP TABLE IF EXISTS users;
    DROP TABLE IF EXISTS organizations;
  `);
};
