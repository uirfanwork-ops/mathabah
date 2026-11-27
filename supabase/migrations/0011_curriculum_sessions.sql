-- ─────────────────────────────────────────────────────────────────────────────
-- Curriculum: per-course class sessions, recordings and transcripts.
--
--   course_sessions      the semester outline (date, topic, planned content)
--   session_recordings   one per session: recording link, AI coverage analysis,
--                        teacher-approved summary, publish state
--   session_transcripts  raw transcript text — teacher/admin only (students
--                        get the reviewed summary, never the transcript)
--   course_resources     + session_id (files attached to a session)
--                        + kind ('resource' | 'syllabus')
-- ─────────────────────────────────────────────────────────────────────────────

create or replace function public.teaches_course(target uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.courses c
    join public.teachers t on t.id = c.teacher_id
    where c.id = target and t.profile_id = auth.uid()
  );
$$;

create table if not exists public.course_sessions (
  id uuid primary key default gen_random_uuid(),
  course_id uuid not null references public.courses(id) on delete cascade,
  session_number int,
  session_date date,
  topic text not null,
  planned_content text,
  created_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists course_sessions_course_idx
  on public.course_sessions(course_id, session_date, session_number);

create table if not exists public.session_recordings (
  id uuid primary key default gen_random_uuid(),
  session_id uuid not null unique references public.course_sessions(id) on delete cascade,
  recording_url text,
  source text not null default 'upload' check (source in ('upload', 'zoom')),
  status text not null default 'pending'
    check (status in ('pending', 'processing', 'needs_review', 'published', 'failed')),
  analysis jsonb,
  summary text,
  error text,
  analyzed_at timestamptz,
  published_at timestamptz,
  published_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.session_transcripts (
  session_id uuid primary key references public.course_sessions(id) on delete cascade,
  filename text,
  transcript_text text not null,
  duration_seconds int,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.course_resources
  add column if not exists session_id uuid references public.course_sessions(id) on delete set null,
  add column if not exists kind text not null default 'resource';
create index if not exists course_resources_session_idx on public.course_resources(session_id);

alter table public.course_sessions enable row level security;
alter table public.session_recordings enable row level security;
alter table public.session_transcripts enable row level security;

-- course_sessions: admin all · course teacher all · enrolled students read
create policy course_sessions_admin_all on public.course_sessions
  for all using (public.is_admin()) with check (public.is_admin());
create policy course_sessions_teacher_rw on public.course_sessions
  for all using (public.teaches_course(course_id)) with check (public.teaches_course(course_id));
create policy course_sessions_student_read on public.course_sessions
  for select using (
    exists (select 1 from public.enrollments e
            where e.course_id = course_sessions.course_id
              and e.student_id = public.current_student_id())
  );

-- session_recordings: admin all · course teacher all · students read published
create policy session_recordings_admin_all on public.session_recordings
  for all using (public.is_admin()) with check (public.is_admin());
create policy session_recordings_teacher_rw on public.session_recordings
  for all using (
    exists (select 1 from public.course_sessions s
            where s.id = session_recordings.session_id and public.teaches_course(s.course_id))
  ) with check (
    exists (select 1 from public.course_sessions s
            where s.id = session_recordings.session_id and public.teaches_course(s.course_id))
  );
create policy session_recordings_student_read on public.session_recordings
  for select using (
    status = 'published' and exists (
      select 1 from public.course_sessions s
      join public.enrollments e on e.course_id = s.course_id
      where s.id = session_recordings.session_id
        and e.student_id = public.current_student_id())
  );

-- session_transcripts: admin all · course teacher all · no student access
create policy session_transcripts_admin_all on public.session_transcripts
  for all using (public.is_admin()) with check (public.is_admin());
create policy session_transcripts_teacher_rw on public.session_transcripts
  for all using (
    exists (select 1 from public.course_sessions s
            where s.id = session_transcripts.session_id and public.teaches_course(s.course_id))
  ) with check (
    exists (select 1 from public.course_sessions s
            where s.id = session_transcripts.session_id and public.teaches_course(s.course_id))
  );
