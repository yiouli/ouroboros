create table if not exists greetings (id serial primary key, name text not null, created_at timestamptz not null default now());
