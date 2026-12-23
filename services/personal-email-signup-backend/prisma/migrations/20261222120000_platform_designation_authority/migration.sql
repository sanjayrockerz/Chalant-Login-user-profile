BEGIN;

CREATE TYPE "PlatformDesignationKind" AS ENUM ('CURATOR', 'CREATOR');
CREATE TYPE "PlatformDesignationState" AS ENUM ('CURRENT', 'REVOKED');

CREATE TABLE public.platform_designation_facts (
  id uuid PRIMARY KEY,
  auth_subject uuid NOT NULL,
  designation "PlatformDesignationKind" NOT NULL,
  state "PlatformDesignationState" NOT NULL DEFAULT 'CURRENT',
  revision bigint NOT NULL DEFAULT 1,
  designated_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  revoked_at timestamptz(6),
  changed_at timestamptz(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT platform_designation_facts_revision_positive CHECK (revision > 0),
  CONSTRAINT platform_designation_facts_state_time_consistent CHECK (
    (state = 'CURRENT' AND revoked_at IS NULL)
    OR (state = 'REVOKED' AND revoked_at IS NOT NULL)
  ),
  CONSTRAINT platform_designation_facts_auth_subject_fkey
    FOREIGN KEY (auth_subject) REFERENCES public."User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT platform_designation_facts_subject_kind_key UNIQUE (auth_subject, designation)
);

CREATE INDEX platform_designation_facts_subject_idx
  ON public.platform_designation_facts (auth_subject);

CREATE FUNCTION public.guard_platform_designation_fact_revision()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revision <> 1 OR NEW.state <> 'CURRENT' OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'platform designation must begin as a current revision one fact'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.auth_subject IS DISTINCT FROM OLD.auth_subject
     OR NEW.designation IS DISTINCT FROM OLD.designation
     OR NEW.designated_at IS DISTINCT FROM OLD.designated_at THEN
    RAISE EXCEPTION 'platform designation identity is immutable'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.revision <> OLD.revision + 1 THEN
    RAISE EXCEPTION 'platform designation revision must advance exactly once'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.state = OLD.state THEN
    RAISE EXCEPTION 'platform designation update must change lifecycle state'
      USING ERRCODE = '23514';
  END IF;
  IF NEW.state = 'REVOKED' THEN
    NEW.revoked_at := transaction_timestamp();
  ELSE
    NEW.revoked_at := NULL;
  END IF;
  NEW.changed_at := transaction_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER platform_designation_facts_revision_guard
BEFORE INSERT OR UPDATE ON public.platform_designation_facts
FOR EACH ROW EXECUTE FUNCTION public.guard_platform_designation_fact_revision();

COMMENT ON TABLE public.platform_designation_facts IS
  'Auth-owned platform Curator and Creator designation facts. Appointment workflows are separately governed.';
COMMENT ON COLUMN public.platform_designation_facts.revision IS
  'Monotonic per-subject and designation source revision; changed for each lifecycle state transition.';

-- No public or application write authority is granted by this migration.
REVOKE ALL ON TABLE public.platform_designation_facts FROM PUBLIC;
REVOKE ALL ON FUNCTION public.guard_platform_designation_fact_revision() FROM PUBLIC;

COMMIT;
