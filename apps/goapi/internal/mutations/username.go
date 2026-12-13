package mutations

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"bsb/goapi/internal/identity"
	"bsb/goapi/internal/status/metrics"
)

func (h handlers) username(w http.ResponseWriter, r *http.Request, _ map[string]any) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	id := q.Get("userID")
	principal := identity.FederationUser(r.Context())
	if principal != "" {
		id = principal
	}
	name := q.Get("username")
	admin := q.Has("adminUserID")
	if err != nil || (!q.Has("userID") && principal == "") || len(q["userID"]) > 1 || len(q["username"]) != 1 || len(q["adminUserID"]) > 1 || id == "undefined" || len(utf16.Encode([]rune(name))) > 64 {
		status(w, 400)
		return
	}
	name = strings.Map(func(ch rune) rune {
		if ch < 32 || (ch >= 127 && ch <= 159) {
			return -1
		}
		return ch
	}, name)
	timings := []string{}
	stamp := func() { timings = append(timings, strconv.FormatInt(time.Now().UnixMilli(), 10)) }
	stamp()
	stamp()
	target := id
	ctx := r.Context()
	if admin {
		if subtle.ConstantTimeCompare([]byte(publicID(q.Get("adminUserID"))), []byte(h.admin)) != 1 {
			status(w, 403)
			return
		}
	} else {
		if name == id {
			status(w, 400)
			return
		}
		if h.db == nil {
			status(w, 500)
			return
		}
		if len(utf16.Encode([]rune(name))) > number(h.config, "minUserIDLength", 30) {
			var matches bool
			if err = h.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "userNames" WHERE "userID"=$1)`, publicID(name)).Scan(&matches); err != nil {
				status(w, 500)
				return
			}
			if matches {
				status(w, 400)
				return
			}
		}
		if principal == "" {
			target = publicID(id)
		}
		stamp()
		blocked, err := nameBlocked(ctx, h.db, target)
		if err != nil {
			status(w, 500)
			return
		}
		if blocked {
			status(w, 200)
			return
		}
		stamp()
		if client := metrics.RedisClient(ctx); client != nil {
			allowed, err := client.SetNX(ctx, "lock.setUsername:"+target, "1", time.Minute).Result()
			if err != nil {
				status(w, 500)
				return
			}
			if !allowed {
				message(w, 429, "只能每分钟修改一次用户名")
				return
			}
		}
	}
	if h.db == nil {
		status(w, 500)
		return
	}
	var old string
	err = h.db.QueryRowContext(ctx, `SELECT "userName" FROM "userNames" WHERE "userID"=$1 LIMIT 1`, target).Scan(&old)
	stamp()
	if err == nil && old == name {
		status(w, 200)
		return
	}
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		status(w, 500)
		return
	}
	allowed, err := h.moderation.check(ctx, name)
	if err != nil {
		status(w, 500)
		return
	}
	if !allowed {
		message(w, 400, "用户名不符合规范")
		return
	}
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		status(w, 500)
		return
	}
	defer tx.Rollback()
	if !admin {
		blocked, err := nameBlocked(ctx, tx, target)
		if err != nil {
			status(w, 500)
			return
		}
		if blocked {
			status(w, 200)
			return
		}
	}
	err = tx.QueryRowContext(ctx, `SELECT "userName" FROM "userNames" WHERE "userID"=$1 LIMIT 1`, target).Scan(&old)
	exists := err == nil
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		status(w, 500)
		return
	}
	if !exists {
		old = ""
	}
	if (exists && old == name) || (!exists && name == target && !admin) {
		status(w, 200)
		return
	}
	locked := 0
	if admin {
		locked = 1
	}
	switch {
	case name == target && !admin:
		_, err = tx.ExecContext(ctx, `DELETE FROM "userNames" WHERE "userID"=$1`, target)
	case exists:
		_, err = tx.ExecContext(ctx, `UPDATE "userNames" SET "userName"=$1,"locked"=$2 WHERE "userID"=$3`, name, locked, target)
	default:
		_, err = tx.ExecContext(ctx, `INSERT INTO "userNames" ("userID","userName","locked") VALUES ($1,$2,$3)`, target, name, locked)
	}
	if err != nil {
		status(w, 500)
		return
	}
	stamp()
	schema := "privateDB"
	if h.postgres {
		schema = "private"
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO `+schema+`."userNameLogs" ("userID","newUserName","oldUserName","updatedByAdmin","updatedAt") VALUES ($1,$2,$3,$4,$5)`, target, name, old, locked, time.Now().UnixMilli())
	if err != nil || tx.Commit() != nil {
		status(w, 500)
		return
	}
	stamp()
	message(w, 200, strings.Join(timings, ", "))
}

func nameBlocked(ctx context.Context, db interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, id string) (bool, error) {
	var blocked bool
	err := db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "userNames" WHERE "userID"=$1 AND locked=1) OR EXISTS(SELECT 1 FROM "shadowBannedUsers" WHERE "userID"=$1)`, id).Scan(&blocked)
	return blocked, err
}
