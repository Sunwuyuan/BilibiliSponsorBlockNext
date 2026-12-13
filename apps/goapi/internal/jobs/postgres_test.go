package jobs

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "github.com/lib/pq"
)

func TestPostgresMaintenance(t *testing.T) {
	dsn := os.Getenv("JOBS_TEST_POSTGRES_DSN")
	if dsn == "" {
		t.Skip("set JOBS_TEST_POSTGRES_DSN for PostgreSQL integration")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	ctx := context.Background()
	t.Setenv("ANALYTICS_DB_NAME", "")
	cols := strings.Split(archiveColumns, ", ")
	for i, c := range cols {
		kind := "TEXT"
		switch c {
		case `"startTime"`, `"endTime"`, `"votes"`, `"timeSubmitted"`, `"views"`, `"hidden"`, `"shadowHidden"`, `"videoDuration"`:
			kind = "NUMERIC"
		}
		cols[i] = c + " " + kind
	}
	exec(t, db, `CREATE TEMP TABLE "sponsorTimes" (`+strings.Join(cols, ",")+`);CREATE TEMP TABLE "archivedSponsorTimes" (LIKE "sponsorTimes");CREATE TEMP TABLE "videoInfo" ("videoID" text,cid text,"channelID" text,title text,part int,"partTitile" text,published numeric,UNIQUE("videoID",cid));CREATE TEMP TABLE "portVideo" ("UUID" text,"bvID" text,"biliDuration" numeric,cid text,hidden numeric)`)
	exec(t, db, `INSERT INTO "sponsorTimes" ("UUID","videoID","userID",service,"timeSubmitted",votes,"endTime","startTime",views,"shadowHidden",category) VALUES ('a','b','c','YouTube',1704180000000,0,60,0,4,0,'sponsor'),('x','y','PORT','YouTube',1,-3,0,0,0,0,'sponsor')`)
	if err = archive(ctx, db, true, -2, 100); err != nil {
		t.Fatal(err)
	}
	if scalar(t, db, `SELECT COUNT(*) FROM "archivedSponsorTimes"`) != "1" {
		t.Fatal("archive")
	}
	if err = applyDetail(ctx, db, true, "b", videoDetail{Pages: []videoPage{{CID: 3, Duration: 50}}}); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "statistics.json")
	now := time.Date(2024, 1, 3, 0, 1, 0, 0, time.UTC)
	for i := 0; i < 2; i++ {
		if err = statistics(ctx, db, path, now); err != nil {
			t.Fatal(err)
		}
	}
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc object
	if err = json.Unmarshal(b, &doc); err != nil {
		t.Fatal(err)
	}
	if section(doc, "summary")["skipCount"] != float64(4) || len(doc["skipSnapshots"].([]any)) != 1 || len(doc["activity"].([]any)) != 3 {
		t.Fatalf("unexpected snapshot: %v", doc["summary"])
	}
	exec(t, db, `CREATE TEMP TABLE stats_state(id int PRIMARY KEY,source_updated_at text,generated_at text,payload jsonb);CREATE TEMP TABLE stats_daily(date date PRIMARY KEY,payload jsonb);CREATE TEMP TABLE stats_hourly_snapshot(source_updated_at text PRIMARY KEY,captured_at text,payload jsonb)`)
	if err = archiveStatistics(ctx, db, doc); err != nil {
		t.Fatal(err)
	}
	if scalar(t, db, `SELECT COUNT(*) FROM stats_daily`) != "3" {
		t.Fatal("missing archive rows")
	}
	doc["sourceUpdatedAt"] = "2020"
	if err = archiveStatistics(ctx, db, doc); err == nil {
		t.Fatal("stale snapshot accepted")
	}
}
