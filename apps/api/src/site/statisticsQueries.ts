export const totals = `
SELECT COUNT(*) FILTER (
           WHERE "shadowHidden" != 1 AND "votes" >= 0
       ) AS total_submissions,
       COALESCE(SUM("views") FILTER (
           WHERE "shadowHidden" != 1 AND "votes" >= 0
       ), 0) AS skip_count,
       COALESCE(SUM(("endTime" - "startTime") / 60 * "views") FILTER (
           WHERE "shadowHidden" != 1 AND "votes" >= 0
       ), 0) AS minutes_saved,
       COUNT(DISTINCT ("service", "videoID")) FILTER (
           WHERE "userID" <> 'PORT' AND "timeSubmitted" > 0
             AND "shadowHidden" != 1 AND "votes" >= 0
       ) AS covered_videos,
       COUNT(DISTINCT "userID") FILTER (
           WHERE "userID" <> 'PORT' AND "timeSubmitted" > 0
       ) AS contributor_count
FROM "sponsorTimes"
`;

export const coverage = `
WITH first_coverage AS (
    SELECT MIN((to_timestamp("timeSubmitted" / 1000.0)
                AT TIME ZONE 'Asia/Shanghai')::date) AS coverage_day
    FROM "sponsorTimes"
    WHERE "userID" <> 'PORT'
      AND "timeSubmitted" > 0
      AND "videoID" <> ''
      AND "shadowHidden" != 1
      AND "votes" >= 0
    GROUP BY "service", "videoID"
)
SELECT coverage_day::text, COUNT(*)
FROM first_coverage
GROUP BY coverage_day
ORDER BY coverage_day
`;

export const hours = `
WITH hourly AS (
    SELECT (to_timestamp("timeSubmitted" / 1000.0)
            AT TIME ZONE 'Asia/Shanghai')::date AS submission_day,
           EXTRACT(hour FROM to_timestamp("timeSubmitted" / 1000.0)
                   AT TIME ZONE 'Asia/Shanghai')::integer AS submission_hour,
           COUNT(DISTINCT "userID") AS contributors,
           COUNT(*) AS submissions
    FROM "sponsorTimes"
    WHERE "userID" <> 'PORT'
      AND "timeSubmitted" > 0
      AND (to_timestamp("timeSubmitted" / 1000.0)
           AT TIME ZONE 'Asia/Shanghai')::date BETWEEN $1 AND $2
    GROUP BY submission_day, submission_hour
)
SELECT submission_hour,
       SUM(contributors) AS contributors,
       SUM(submissions) AS submissions
FROM hourly
GROUP BY submission_hour
ORDER BY submission_hour
`;

export const contributors = `
WITH per_user AS (
    SELECT "userID", COUNT(*) AS submissions
    FROM "sponsorTimes"
    WHERE "userID" <> 'PORT'
      AND "timeSubmitted" > 0
    GROUP BY "userID"
), bucketed AS (
    SELECT CASE
               WHEN submissions = 1 THEN 1
               WHEN submissions <= 5 THEN 2
               WHEN submissions <= 20 THEN 3
               WHEN submissions <= 100 THEN 4
               WHEN submissions <= 500 THEN 5
               ELSE 6
           END AS bucket,
           COUNT(*) AS contributors,
           SUM(submissions) AS submissions
    FROM per_user
    GROUP BY bucket
)
SELECT bucket, contributors, submissions
FROM bucketed
ORDER BY bucket
`;

export const categories = `
SELECT "category",
       COUNT(*) AS submissions,
       COALESCE(SUM("views"), 0) AS skip_count,
       COALESCE(SUM(("endTime" - "startTime") / 60 * "views"), 0) AS minutes_saved
FROM "sponsorTimes"
WHERE "userID" <> 'PORT'
  AND "timeSubmitted" > 0
  AND "shadowHidden" != 1
  AND "votes" >= 0
GROUP BY "category"
ORDER BY submissions DESC
`;

export const rolling = `
SELECT COUNT(DISTINCT "userID")
FROM "sponsorTimes"
WHERE "userID" <> 'PORT'
  AND "timeSubmitted" > $1
  AND "timeSubmitted" <= $2
`;

// Convert each user's active days into non-overlapping intervals in the rolling 30-day window.
// Aggregate in PostgreSQL so the server only receives one row per day.
export const activity = `
WITH user_days AS (
    SELECT (to_timestamp("timeSubmitted" / 1000.0) AT TIME ZONE 'Asia/Shanghai')::date AS day,
           "userID", count(*) AS n
    FROM "sponsorTimes" WHERE "userID" <> 'PORT' AND "timeSubmitted" > 0
    GROUP BY 1, 2
), spans AS (
    SELECT day, n, least(day + 30, lead(day) OVER (PARTITION BY "userID" ORDER BY day)) AS stop
    FROM user_days WHERE day BETWEEN '2024-01-01' AND $1::date
), changes AS (
    SELECT day, count(*) AS active, sum(n) AS n, count(*) AS delta FROM spans GROUP BY day
    UNION ALL SELECT stop, 0, 0, -count(*) FROM spans GROUP BY stop
), daily AS (
    SELECT day, sum(active) AS active, sum(n) AS n, sum(delta) AS delta FROM changes GROUP BY day
), calendar AS (
    SELECT generate_series('2024-01-01'::date, $1::date, interval '1 day')::date AS day
)
SELECT day::text AS date, coalesce(active,0)::int AS dau, sum(coalesce(delta,0)) OVER (ORDER BY day)::int AS mau30,
       coalesce(n,0)::int AS "dailySubmissions", sum(coalesce(n,0)) OVER (ORDER BY day)::int AS "cumulativeSubmissions"
FROM calendar LEFT JOIN daily USING(day) ORDER BY day`;
