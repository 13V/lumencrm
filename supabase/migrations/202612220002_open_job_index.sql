-- The five-minute automations look up open jobs. Without this they read all of job_runs (67,000 rows) every time.
create index if not exists job_runs_open_idx on public.job_runs(created_at) where status in ('pending','failed','running');
