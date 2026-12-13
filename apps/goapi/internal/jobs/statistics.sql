WITH user_days AS (
    SELECT (to_timestamp("timeSubmitted"/1000.0) AT TIME ZONE 'Asia/Shanghai')::date AS day,
           "userID", count(*) AS n
    FROM "sponsorTimes" WHERE "userID" <> 'PORT' AND "timeSubmitted" > 0 GROUP BY 1,2
), spans AS (
    SELECT day,n,least(day+30,lead(day) OVER (PARTITION BY "userID" ORDER BY day)) AS stop
    FROM user_days WHERE day BETWEEN '2024-01-01' AND $1::date
), changes AS (
    SELECT day,count(*) AS active,sum(n) AS n,count(*) AS delta FROM spans GROUP BY day
    UNION ALL SELECT stop,0,0,-count(*) FROM spans GROUP BY stop
), daily AS (
    SELECT day,sum(active) AS active,sum(n) AS n,sum(delta) AS delta FROM changes GROUP BY day
), first_coverage AS (
    SELECT min((to_timestamp("timeSubmitted"/1000.0) AT TIME ZONE 'Asia/Shanghai')::date) AS day
    FROM "sponsorTimes" WHERE "userID" <> 'PORT' AND "timeSubmitted">0 AND "videoID"<>'' AND "shadowHidden"!=1 AND votes>=0 GROUP BY service,"videoID"
), coverage AS (SELECT day,count(*) AS covered FROM first_coverage GROUP BY day),
calendar AS (SELECT generate_series('2024-01-01'::date,$1::date,interval '1 day')::date AS day),
activity AS (
    SELECT day::text AS date,coalesce(active,0) AS dau,sum(coalesce(delta,0)) OVER w AS mau30,
           coalesce(n,0) AS "dailySubmissions",sum(coalesce(n,0)) OVER w AS "cumulativeSubmissions",
           coalesce(covered,0) AS "dailyCoveredVideos",sum(coalesce(covered,0)) OVER w AS "cumulativeCoveredVideos"
    FROM calendar LEFT JOIN daily USING(day) LEFT JOIN coverage USING(day) WINDOW w AS (ORDER BY day)
), totals AS (
    SELECT count(*) FILTER (WHERE "shadowHidden"!=1 AND votes>=0) AS "totalSubmissions",
           coalesce(sum(views) FILTER (WHERE "shadowHidden"!=1 AND votes>=0),0) AS "skipCount",
           round(coalesce(sum(("endTime"-"startTime")/60.0*views) FILTER (WHERE "shadowHidden"!=1 AND votes>=0),0)::numeric) AS "minutesSaved",
           count(DISTINCT (service,"videoID")) FILTER (WHERE "userID"<>'PORT' AND "timeSubmitted">0 AND "shadowHidden"!=1 AND votes>=0) AS "coveredVideos",
           count(DISTINCT "userID") FILTER (WHERE "userID"<>'PORT' AND "timeSubmitted">0) AS "contributorCount",
           count(DISTINCT "userID") FILTER (WHERE "userID"<>'PORT' AND "timeSubmitted">$2::bigint-86400000 AND "timeSubmitted"<=$2) AS "dau24h"
    FROM "sponsorTimes"
), hourly AS (
    SELECT (to_timestamp("timeSubmitted"/1000.0) AT TIME ZONE 'Asia/Shanghai')::date AS day,
           extract(hour FROM to_timestamp("timeSubmitted"/1000.0) AT TIME ZONE 'Asia/Shanghai')::int AS hour,
           count(DISTINCT "userID") AS contributors,count(*) AS submissions
    FROM "sponsorTimes" WHERE "userID"<>'PORT' AND "timeSubmitted">0
    AND (to_timestamp("timeSubmitted"/1000.0) AT TIME ZONE 'Asia/Shanghai')::date BETWEEN $1::date-89 AND $1::date GROUP BY 1,2
), points AS (
    SELECT hour,round(coalesce(sum(contributors),0)/90,1) AS "averageContributors",round(coalesce(sum(submissions),0)/90,1) AS "averageSubmissions"
    FROM generate_series(0,23) AS h(hour) LEFT JOIN hourly USING(hour) GROUP BY hour
), per_user AS (SELECT sum(n) AS n FROM user_days GROUP BY "userID"), buckets AS (
    SELECT CASE WHEN n=1 THEN 1 WHEN n<=5 THEN 2 WHEN n<=20 THEN 3 WHEN n<=100 THEN 4 WHEN n<=500 THEN 5 ELSE 6 END AS bucket,n FROM per_user
), contributors AS (
    SELECT bucket,(ARRAY['1','2–5','6–20','21–100','101–500','501+'])[bucket] AS range,count(*) AS contributors,sum(n) AS submissions FROM buckets GROUP BY bucket
), categories AS (
    SELECT category,count(*) AS submissions,coalesce(sum(views),0) AS "skipCount",round(coalesce(sum(("endTime"-"startTime")/60.0*views),0)::numeric) AS "minutesSaved"
    FROM "sponsorTimes" WHERE "userID"<>'PORT' AND "timeSubmitted">0 AND "shadowHidden"!=1 AND votes>=0 GROUP BY category
)
SELECT jsonb_build_object(
    'activity',(SELECT jsonb_agg(activity ORDER BY date) FROM activity),
    'summary',(SELECT to_jsonb(totals) FROM totals) || (SELECT jsonb_build_object('dau',dau,'mau30',mau30,'communitySubmissions',"cumulativeSubmissions") FROM activity ORDER BY date DESC LIMIT 1),
    'hourlyContribution',jsonb_build_object('periodDays',90,'points',(SELECT jsonb_agg(points ORDER BY hour) FROM points)),
    'categoryDistribution',coalesce((SELECT jsonb_agg(categories ORDER BY submissions DESC,category) FROM categories),'[]'),
    'contributorDistribution',coalesce((SELECT jsonb_agg(to_jsonb(c)-'bucket' ORDER BY bucket) FROM contributors AS c),'[]')
)
