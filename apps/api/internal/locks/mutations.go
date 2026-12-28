package locks

import (
	"bsb/goapi/internal/identity"
	"context"
	"database/sql"
	"encoding/json"
	"net/http"
	"slices"
)

func hash(value string, rounds int) string {
	return identity.Hash(value, rounds)
}

type change struct {
	Video      string `json:"videoID"`
	User       string `json:"userID"`
	Categories []any  `json:"categories"`
	Actions    []any  `json:"actionTypes"`
	Reason     string `json:"reason"`
}
type pair struct {
	Category string `json:"category"`
	Action   string `json:"actionType"`
}

func (a api) mutate(w http.ResponseWriter, r *http.Request) {
	var input change
	if err := json.NewDecoder(r.Body).Decode(&input); err != nil || input.Video == "" || input.User == "" || len(input.Categories) == 0 || input.Actions != nil && len(input.Actions) == 0 {
		jsonReply(w, 400, map[string]string{"message": "Bad Format"})
		return
	}
	if input.Actions == nil {
		input.Actions = []any{"skip", "mute"}
	}
	user := hash(input.User, 5000)
	var vip bool
	ctx := r.Context()
	if err := a.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1)`, user).Scan(&vip); err != nil {
		failure(w, 500)
		return
	}
	if !vip {
		jsonReply(w, 403, map[string]string{"message": "Must be a VIP to lock videos."})
		return
	}
	tx, err := a.db.BeginTx(ctx, nil)
	if err != nil {
		failure(w, 500)
		return
	}
	defer tx.Rollback()
	// The historical schema permits duplicate global locks. Serialize writes per video on PostgreSQL.
	if a.postgres {
		if _, err = tx.ExecContext(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, input.Video); err != nil {
			failure(w, 500)
			return
		}
	}
	submitted := []string{}
	values := []pair{}
	videoHash := hash(input.Video, 1)
	for _, item := range input.Categories {
		category, ok := item.(string)
		if !ok {
			continue
		}
		def := a.categories[category]
		for _, item := range input.Actions {
			action, ok := item.(string)
			if !ok {
				continue
			}
			if r.Method == http.MethodDelete {
				_, err = tx.ExecContext(ctx, `DELETE FROM "lockCategories" WHERE "videoID"=$1 AND category=$2 AND "actionType"=$3 AND service='YouTube'`, input.Video, category, action)
			} else if def.Enabled && slices.Contains(def.Actions, action) {
				if !slices.Contains(submitted, category) {
					submitted = append(submitted, category)
				}
				values = append(values, pair{category, action})
				err = writeLock(ctx, tx, input, category, action, user, videoHash)
			}
			if err != nil {
				if r.Method == http.MethodPost {
					jsonReply(w, 500, map[string]string{"message": "Internal Server Error: Could not write marker to the database."})
				} else {
					failure(w, 500)
				}
				return
			}
		}
	}
	if tx.Commit() != nil {
		failure(w, 500)
		return
	}
	if r.Method == http.MethodDelete {
		jsonReply(w, 200, map[string]string{"message": "Removed lock categories entries for video " + input.Video})
		return
	}
	jsonReply(w, 200, map[string]any{"submitted": submitted, "submittedValues": values})
}

func writeLock(ctx context.Context, tx *sql.Tx, input change, category, action, user, videoHash string) error {
	result, err := tx.ExecContext(ctx, `INSERT INTO "lockCategories" ("videoID",category,"actionType","userID","hashedVideoID",reason,service)
 SELECT $1,$2,$3,$4,$5,$6,'YouTube' WHERE NOT EXISTS(SELECT 1 FROM "lockCategories" WHERE "videoID"=$1 AND category=$2 AND "actionType"=$3 AND service='YouTube' AND cid='')`, input.Video, category, action, user, videoHash, input.Reason)
	if err != nil || input.Reason == "" {
		return err
	}
	added, err := result.RowsAffected()
	if err != nil || added != 0 {
		return err
	}
	_, err = tx.ExecContext(ctx, `UPDATE "lockCategories" SET reason=$1,"userID"=$2 WHERE "videoID"=$3 AND category=$4 AND "actionType"=$5 AND service='YouTube' AND cid=''`, input.Reason, user, input.Video, category, action)
	return err
}
