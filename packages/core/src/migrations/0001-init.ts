export const init = `
create type room_type as enum ('space', 'room', 'thread');
-- Declared from weakest to strongest: max(role) relies on this order.
create type room_role as enum ('viewer', 'member', 'admin');

create table users (
  id text primary key,
  name text not null,
  email text,
  avatar_url text,
  profile_updated_at timestamptz not null,
  disabled_at timestamptz,
  deleted_at timestamptz
);

create table rooms (
  id uuid primary key,
  parent_id uuid references rooms (id),
  space_id uuid not null references rooms (id),
  path uuid[] not null,
  access_root_id uuid not null references rooms (id),
  type room_type not null,
  name text not null,
  is_private boolean not null default false,
  external_id text unique,
  metadata jsonb not null default '{}',
  created_by text,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  check ((type = 'space') = (parent_id is null)),
  check (type <> 'space' or not is_private)
);
create index rooms_parent on rooms (parent_id, id);
create index rooms_space on rooms (space_id);
create index rooms_access_root on rooms (access_root_id);
create index rooms_path on rooms using gin (path);

create table memberships (
  room_id uuid not null references rooms (id) on delete cascade,
  user_id text not null references users (id),
  -- Null after removal: updated_at then stops older tokens from restoring access.
  role room_role,
  updated_at timestamptz not null,
  primary key (room_id, user_id)
);
create index memberships_user on memberships (user_id);

create table deleted_rooms (
  id uuid primary key,
  external_id text,
  deleted_at timestamptz not null
);
create index deleted_rooms_external on deleted_rooms (external_id);

create table events (
  id bigint generated always as identity primary key,
  type text not null,
  payload jsonb not null,
  created_at timestamptz not null default clock_timestamp()
);

create table event_cursors (
  service text primary key,
  last_event_id bigint not null
);

create table services (
  name text primary key,
  public_url text not null,
  version text not null,
  last_seen_at timestamptz not null
);

-- Highest role on the part of the path that starts at the access root.
create function effective_role(p_user text, p_path uuid[], p_access_root uuid)
returns room_role language sql stable as $$
  select max(m.role)
  from memberships m
  where m.user_id = p_user
    and m.room_id = any (p_path[array_position(p_path, p_access_root):])
$$;
`;
