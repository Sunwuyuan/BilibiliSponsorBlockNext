CREATE TABLE IF NOT EXISTS public.bsb_federation_changes (
  id bigserial PRIMARY KEY, actor text NOT NULL, kind text NOT NULL, payload jsonb NOT NULL
);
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
