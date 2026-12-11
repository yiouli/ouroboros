create table if not exists sessions (id text primary key, user_name text not null, created_at timestamptz not null default now());
create table if not exists jobs (id serial primary key, text text not null, state text not null, created_at timestamptz not null default now());
create table if not exists notes (id serial primary key, body text not null);
