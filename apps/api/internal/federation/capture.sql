CREATE TABLE IF NOT EXISTS public.bsb_federation_changes (
  id bigserial PRIMARY KEY, actor text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL
);
-- Coalesce hot counters without extending the signed operation log. A new
-- ticket prevents a concurrent write from being acknowledged by an older read.
CREATE TABLE IF NOT EXISTS public.bsb_federation_stats (
  uuid text PRIMARY KEY, ticket bigserial UNIQUE NOT NULL
);
CREATE OR REPLACE FUNCTION public.bsb_federation_stats_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.bsb_federation_stats(uuid) VALUES(NEW."UUID")
    ON CONFLICT(uuid) DO UPDATE SET ticket=excluded.ticket;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER bsb_public_stats AFTER INSERT OR UPDATE OF views,"videoDuration",votes,hidden,"shadowHidden",cid,"videoID","UUID","userID","startTime","endTime",category,"actionType"
  ON public."sponsorTimes" FOR EACH ROW WHEN (NEW.hidden=0 AND NEW."shadowHidden"=0 AND NEW.votes>-2 AND NEW."UUID" IS NOT NULL)
  EXECUTE FUNCTION public.bsb_federation_stats_change();
CREATE OR REPLACE FUNCTION public.bsb_federation_segment_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor text; kind text; payload jsonb;
BEGIN
  IF TG_OP='DELETE' THEN
    IF OLD.hidden<>0 OR OLD."shadowHidden"<>0 OR OLD.votes<=-2 THEN RETURN NULL; END IF;
    actor:=OLD."userID"; kind:='withdraw'; payload:=jsonb_build_object('uuid',OLD."UUID");
  ELSIF NEW.hidden=0 AND NEW."shadowHidden"=0 AND NEW.votes>-2 THEN
    actor:=NEW."userID"; kind:='segment'; payload:=jsonb_build_object('uuid',NEW."UUID",'video',NEW."videoID",'cid',coalesce(NEW.cid::text,''),'start',NEW."startTime",'end',NEW."endTime",'category',NEW.category,'action',NEW."actionType",'votes',NEW.votes);
  ELSIF TG_OP='UPDATE' THEN
    IF OLD.hidden<>0 OR OLD."shadowHidden"<>0 OR OLD.votes<=-2 THEN RETURN NULL; END IF;
    actor:=OLD."userID"; kind:='withdraw'; payload:=jsonb_build_object('uuid',OLD."UUID");
  ELSE RETURN NULL; END IF;
  INSERT INTO public.bsb_federation_changes(actor,kind,payload) VALUES(actor,kind,payload);
  RETURN NULL;
END $$;
CREATE OR REPLACE FUNCTION public.bsb_federation_name_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    INSERT INTO public.bsb_federation_changes(actor,kind,payload) VALUES(OLD."userID",'name',jsonb_build_object('name',''));
  ELSE
    INSERT INTO public.bsb_federation_changes(actor,kind,payload) VALUES(NEW."userID",'name',jsonb_build_object('name',NEW."userName"));
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER bsb_public_segment AFTER INSERT OR DELETE OR UPDATE OF "UUID","userID","videoID",cid,"startTime","endTime",category,"actionType",votes,hidden,"shadowHidden" ON public."sponsorTimes" FOR EACH ROW EXECUTE FUNCTION public.bsb_federation_segment_change();
CREATE OR REPLACE TRIGGER bsb_public_name AFTER INSERT OR DELETE OR UPDATE OF "userName" ON public."userNames" FOR EACH ROW EXECUTE FUNCTION public.bsb_federation_name_change();
CREATE OR REPLACE FUNCTION public.bsb_federation_port_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'INSERT' AND OLD.hidden=0 AND OLD.votes>-2 AND OLD."UUID" ~ '^[A-Za-z0-9_-]{1,128}$' THEN
    IF TG_OP='DELETE' OR NEW.hidden<>0 OR NEW.votes<=-2 OR (OLD."UUID",OLD."userID") IS DISTINCT FROM (NEW."UUID",NEW."userID") THEN
      INSERT INTO public.bsb_federation_changes(actor,kind,payload) VALUES(OLD."userID",'unport',jsonb_build_object('uuid',OLD."UUID"));
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.hidden=0 AND NEW.votes>-2 AND NEW."UUID" ~ '^[A-Za-z0-9_-]{1,128}$'
    AND NEW."bvID" ~ '^BV[0-9A-Za-z]{10}$' AND NEW."ytbID" ~ '^[A-Za-z0-9_-]{11}$' AND coalesce(NEW.cid,'') ~ '^[0-9]{0,32}$' THEN
    INSERT INTO public.bsb_federation_changes(actor,kind,payload) VALUES(NEW."userID",'port',jsonb_build_object('uuid',NEW."UUID",'video',NEW."bvID",'youtube',NEW."ytbID",'cid',coalesce(NEW.cid,''),'votes',NEW.votes));
  END IF;
  RETURN NULL;
END $$;
CREATE OR REPLACE TRIGGER bsb_public_port AFTER INSERT OR DELETE OR UPDATE OF "UUID","userID","bvID","ytbID",cid,votes,hidden ON public."portVideo" FOR EACH ROW EXECUTE FUNCTION public.bsb_federation_port_change();
