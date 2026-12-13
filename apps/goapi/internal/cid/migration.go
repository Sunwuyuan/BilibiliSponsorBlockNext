package cid

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
)

type candidate struct {
	Segment
	CID           string
	VideoDuration float64
	TimeSubmitted int64
	Ported        int
}
type migratedSegment struct {
	UUID      string  `json:"UUID"`
	Origin    string  `json:"originCid"`
	Start     float64 `json:"startTime"`
	End       float64 `json:"endTime"`
	Category  string  `json:"category"`
	Action    string  `json:"actionType"`
	Duration  float64 `json:"videoDuration"`
	Submitted int64   `json:"timeSubmitted"`
}
type migration struct {
	ID, Video, Old, Next string
	At                   int64
	Duration             float64
	Evidence             json.RawMessage
	Selected             []migratedSegment
}
type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

func candidates(ctx context.Context, q queryer, video, old, next string, lockRows bool) ([]candidate, error) {
	query := `SELECT "UUID","cid","startTime","endTime","category","actionType","videoDuration","timeSubmitted",
 CASE WHEN COALESCE("portUUID",'')<>'' OR COALESCE("ytbID",'')<>'' OR "userID"='PORT' THEN 1 ELSE 0 END
 FROM "sponsorTimes" WHERE "videoID"=$1 AND "cid" IN ($2,$3) AND "service"='YouTube' AND "hidden"=0 AND "shadowHidden"=0 AND "votes">-2 ORDER BY "UUID" LIMIT 1001`
	if lockRows {
		query += " FOR UPDATE"
	}
	rows, err := q.QueryContext(ctx, query, video, old, next)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var result []candidate
	for rows.Next() {
		var s candidate
		if err := rows.Scan(&s.UUID, &s.CID, &s.StartTime, &s.EndTime, &s.Category, &s.ActionType, &s.VideoDuration, &s.TimeSubmitted, &s.Ported); err != nil {
			return nil, err
		}
		result = append(result, s)
	}
	return result, rows.Err()
}

func migrationOrigins(ctx context.Context, q queryer, video, current string, selected []migratedSegment) (map[string]string, error) {
	origins := make(map[string]string, len(selected))
	pending := make(map[string]bool, len(selected))
	for _, s := range selected {
		pending[s.UUID] = true
		origins[s.UUID] = current
	}
	rows, err := q.QueryContext(ctx, `SELECT "segments" FROM "cidMigrationLog" WHERE "videoID"=$1 AND "newCid"=$2 ORDER BY "migratedAt" DESC,"id" DESC`, video, current)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for len(pending) > 0 && rows.Next() {
		var raw []byte
		if err := rows.Scan(&raw); err != nil {
			return nil, err
		}
		var entries []migratedSegment
		if err := json.Unmarshal(raw, &entries); err != nil {
			return nil, err
		}
		for _, s := range entries {
			if pending[s.UUID] {
				if !validCID(s.Origin) {
					return nil, errors.New("invalid migration origin")
				}
				origins[s.UUID] = s.Origin
				delete(pending, s.UUID)
			}
		}
	}
	return origins, rows.Err()
}

func durableSQLite(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, "PRAGMA database_list")
	if err != nil {
		return err
	}
	defer rows.Close()
	files := map[string]string{}
	for rows.Next() {
		var seq int
		var name, file string
		if err := rows.Scan(&seq, &name, &file); err != nil {
			return err
		}
		files[name] = file
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	for _, schema := range []string{"main", "privateDB"} {
		var mode string
		if err := tx.QueryRowContext(ctx, "PRAGMA "+schema+".journal_mode").Scan(&mode); err != nil {
			return err
		}
		if files[schema] == "" || (mode != "delete" && mode != "persist" && mode != "truncate") {
			return errors.New("cid_migration_requires_rollback_journal")
		}
	}
	return nil
}

// commitMigration uses the public connection for both schemas. SQLite needs
// durable attached files and rollback journals for atomic multi-file commit.
func commitMigration(ctx context.Context, db *sql.DB, postgres bool, m migration, snapshot []candidate, owned func(context.Context) error) error {
	if len(snapshot) > 500 || len(m.Selected) == 0 || m.ID == "" || m.At <= 0 || !(m.Duration >= 60 && m.Duration <= 7200) || !json.Valid(m.Evidence) || !bvid.MatchString(m.Video) || !validCID(m.Old) || !validCID(m.Next) || m.Old == m.Next || owned == nil {
		return errors.New("invalid migration")
	}
	if err := owned(ctx); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		return err
	}
	defer tx.Rollback()
	priv := `privateDB."sponsorTimes"`
	if postgres {
		priv = `private."sponsorTimes"`
		for _, stmt := range []string{`SET LOCAL lock_timeout='5s'`, `SET LOCAL statement_timeout='15s'`} {
			if _, err := tx.ExecContext(ctx, stmt); err != nil {
				return err
			}
		}
	} else if err := durableSQLite(ctx, tx); err != nil {
		return err
	}
	latest, err := candidates(ctx, tx, m.Video, m.Old, m.Next, postgres)
	if err != nil {
		return err
	}
	changed := errors.New("cid_migration_snapshot_changed")
	if !slices.Equal(latest, snapshot) {
		return changed
	}
	origins, err := migrationOrigins(ctx, tx, m.Video, m.Old, m.Selected)
	if err != nil {
		return err
	}
	allowed := map[string]candidate{}
	for _, s := range snapshot {
		if s.CID == m.Old && s.Ported == 0 {
			allowed[s.UUID] = s
		}
	}
	times := map[int64]bool{}
	for _, s := range m.Selected {
		c, ok := allowed[s.UUID]
		if !ok || origins[s.UUID] != s.Origin || s.Start != c.StartTime || s.End != c.EndTime || s.Submitted != c.TimeSubmitted || s.Duration != c.VideoDuration || s.Category != c.Category || s.Action != c.ActionType {
			return changed
		}
		delete(allowed, s.UUID)
		times[s.Submitted] = true
		result, err := tx.ExecContext(ctx, `UPDATE "sponsorTimes" SET "cid"=$1 WHERE "UUID"=$2 AND "videoID"=$3 AND "cid"=$4`, m.Next, s.UUID, m.Video, m.Old)
		if err != nil {
			return err
		}
		n, err := result.RowsAffected()
		if err != nil {
			return err
		}
		if n != 1 {
			return changed
		}
	}
	for t := range times {
		_, err = tx.ExecContext(ctx, `INSERT INTO `+priv+` ("videoID","cid","hashedIP","timeSubmitted","service")
 SELECT DISTINCT p."videoID",$1,p."hashedIP",p."timeSubmitted",p."service" FROM `+priv+` p WHERE p."videoID"=$2 AND p."cid"=$3 AND p."timeSubmitted"=$4 AND p."service"='YouTube'
 AND NOT EXISTS (SELECT 1 FROM `+priv+` n WHERE n."videoID"=p."videoID" AND n."cid"=$1 AND n."hashedIP"=p."hashedIP" AND n."timeSubmitted"=p."timeSubmitted" AND n."service"=p."service")`, m.Next, m.Video, m.Old, t)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `DELETE FROM `+priv+` WHERE "videoID"=$1 AND "cid"=$2 AND "timeSubmitted"=$3 AND "service"='YouTube' AND NOT EXISTS
 (SELECT 1 FROM "sponsorTimes" s WHERE s."videoID"=$1 AND s."cid"=$2 AND s."timeSubmitted"=$3 AND s."service"='YouTube')`, m.Video, m.Old, t)
		if err != nil {
			return err
		}
	}
	data, err := json.Marshal(m.Selected)
	if err != nil {
		return err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO "cidMigrationLog" ("id","videoID","oldCid","newCid","migratedAt","duration","algorithm","evidence","segments") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, m.ID, m.Video, m.Old, m.Next, m.At, m.Duration, algorithm, string(m.Evidence), string(data))
	if err != nil {
		return err
	}
	if err := owned(ctx); err != nil {
		return err
	}
	return tx.Commit()
}
