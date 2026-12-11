-- Stand-in for the golden database an operator prepares from masked data (design §10). The official
-- postgres image runs this once, when the data volume is created.
create database golden_v1;
\connect golden_v1
create table greetings (id serial primary key, name text not null, created_at timestamptz not null default now());
insert into greetings (name) values ('golden-seed');
