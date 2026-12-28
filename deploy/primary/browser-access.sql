-- The hourly site statistics query reads only the public segment table.
GRANT USAGE ON SCHEMA public TO bsb_browser;
GRANT SELECT ON public."sponsorTimes" TO bsb_browser;
