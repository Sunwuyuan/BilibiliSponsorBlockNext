// Package jobs runs scheduled public database maintenance on the writable primary.
package jobs

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"os"
	"sync"

	"bsb/goapi/internal/mirror"
)

type object = map[string]any

func section(m object, key string) object { v, _ := m[key].(object); return v }
func text(m object, key string) string    { v, _ := m[key].(string); return v }

// Start must be called once on one scheduler-owning process after migrations.
// Keep config immutable. Cancel ctx, then call the returned wait function before
// closing the public and private pools. Scheduled times use the process timezone.
func Start(ctx context.Context, db, privateDB *sql.DB, postgres bool, config map[string]any) func() {
	var wg sync.WaitGroup
	if config["mode"] != "production" || ctx.Err() != nil {
		return wg.Wait
	}
	launch := func(name, expr string, immediate bool, run func(context.Context) error) {
		schedule, err := parseSchedule(expr)
		if err != nil {
			log.Printf("%s schedule: %v", name, err)
			return
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			schedule.loop(ctx, immediate, func() {
				if err := run(ctx); err != nil && ctx.Err() == nil {
					log.Printf("%s: %v", name, err)
				}
			})
		}()
	}
	if path := os.Getenv("STATS_DATA_FILE"); path != "" && os.Getenv("POSTGRES_DB") != "" && os.Getenv("POSTGRES_USER") != "" {
		launch("site statistics", "0 * * * *", true, func(ctx context.Context) error { return refreshStatistics(ctx, path) })
	}
	if config["readOnly"] == true || db == nil {
		return wg.Wait
	}
	launch("mirror heartbeat", "* * * * *", true, func(ctx context.Context) error {
		return mirror.UpdateHeartbeat(ctx, db)
	})
	crons := section(config, "crons")
	if crons["enabled"] != true {
		return wg.Wait
	}
	dump := section(config, "dumpDatabase")
	if dump["enabled"] == true {
		launch("database dump", "0 6 * * *", false, func(ctx context.Context) error { return dumpDatabase(ctx, db, postgres, dump) })
	}
	launch("CID refresh", "0 5 * * 0", false, func(ctx context.Context) error { return refreshCID(ctx, db, postgres, config) })
	// Legacy configs can contain downvoteSegmentArchive even though startup never scheduled it.
	return wg.Wait
}

func integer(v any) (int64, bool) {
	switch n := v.(type) {
	case int:
		return int64(n), true
	case int64:
		return n, true
	case float64:
		return int64(n), n == float64(int64(n))
	}
	return 0, false
}

const archiveColumns = `"videoID", "startTime", "endTime", "votes", "locked", "incorrectVotes", "UUID", "userID", "timeSubmitted", "views", "category", "service", "actionType", "videoDuration", "hidden", "reputation", "shadowHidden", "hashedVideoID", "userAgent", "description", "cid", "ytbID", "ytbSegmentUUID", "portUUID"`

func archive(ctx context.Context, db *sql.DB, postgres bool, votes, cutoff int64) error {
	const source = ` FROM "sponsorTimes" WHERE "votes" < $1 AND "timeSubmitted" < $2`
	insert := fmt.Sprintf(`INSERT INTO "archivedSponsorTimes" (%s) SELECT %s`, archiveColumns, archiveColumns)
	if postgres {
		_, err := db.ExecContext(ctx, `WITH moved AS (DELETE`+source+` RETURNING `+archiveColumns+`) `+insert+` FROM moved`, votes, cutoff)
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, insert+source, votes, cutoff); err != nil {
		return err
	}
	if _, err = tx.ExecContext(ctx, `DELETE`+source, votes, cutoff); err != nil {
		return err
	}
	return tx.Commit()
}
