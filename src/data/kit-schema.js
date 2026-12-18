/**
 * The kit's own tables, created by `migrate()` before the app's files. Each statement must stay
 * safe to run again: it runs at every start.
 *
 * - `kit_migrations`: the app's applied migration files.
 * - `kit_seen_jti`: ID-token ids already exchanged for a session, kept until shortly after they
 *   expire, so a token cannot be replayed.
 * - `kit_schedules`: per schedule, the time up to which its fire times have been sent
 *   (`fired_through`) and checked for a missed run (`checked_through`), shared by every instance.
 */
export const KIT_SCHEMA = `
create table if not exists kit_migrations (
  name text primary key,
  checksum text not null,
  applied_at timestamptz not null default now()
);

create table if not exists kit_seen_jti (
  jti text primary key,
  expires_at timestamptz not null
);
create index if not exists kit_seen_jti_expires_at on kit_seen_jti (expires_at);

create table if not exists kit_schedules (
  name text not null,
  key text not null,
  fired_through timestamptz not null,
  checked_through timestamptz not null,
  primary key (name, key)
);
`;
