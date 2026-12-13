package mutations

import (
	"context"
	"database/sql"
	"fmt"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"

	"bsb/goapi/internal/cache"
)

func text(values map[string]any, key string) string { result, _ := values[key].(string); return result }
func number(values map[string]any, key string, fallback int) int {
	switch value := values[key].(type) {
	case int:
		return value
	case float64:
		return int(value)
	}
	return fallback
}

// JavaScript parseInt accepts an integer prefix, including hex notation.
var featurePrefix = regexp.MustCompile(`^[+-]?(?:0[xX][0-9A-Fa-f]+|[0-9]+)`)

func featureID(raw any) int {
	input := featurePrefix.FindString(strings.TrimSpace(fmt.Sprint(raw)))
	digits := strings.TrimPrefix(strings.TrimPrefix(input, "+"), "-")
	base := 10
	if strings.HasPrefix(strings.ToLower(digits), "0x") {
		base = 0
	}
	n, err := strconv.ParseInt(input, base, 32)
	if err != nil {
		return 0
	}
	return int(n)
}

func (h handlers) feature(w http.ResponseWriter, r *http.Request, body map[string]any) {
	target, admin := text(body, "userID"), text(body, "adminUserID")
	if target == "" || admin == "" {
		status(w, 400)
		return
	}
	issuer := publicID(admin)
	id := featureID(body["feature"])
	if h.db == nil {
		status(w, 500)
		return
	}
	ctx := r.Context()
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		status(w, 500)
		return
	}
	defer tx.Rollback()
	var vip bool
	if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1)`, issuer).Scan(&vip); err != nil {
		status(w, 500)
		return
	}
	if !vip && issuer != h.admin {
		status(w, 403)
		return
	}
	if id != 1 && id != 2 {
		message(w, 400, "Invalid feature")
		return
	}
	if body["enabled"] == "false" {
		_, err = tx.ExecContext(ctx, `DELETE FROM "userFeatures" WHERE "userID"=$1 AND "feature"=$2`, target, id)
	} else {
		_, err = tx.ExecContext(ctx, `INSERT INTO "userFeatures" ("userID","feature","issuerUserID","timeSubmitted") VALUES ($1,$2,$3,$4) ON CONFLICT ("userID","feature") DO NOTHING`, target, id, issuer, time.Now().UnixMilli())
	}
	if err != nil || tx.Commit() != nil {
		status(w, 500)
		return
	}
	if err = h.clearKey(ctx, fmt.Sprintf("user.v1.%s.feature.%d", target, id)); err != nil {
		status(w, 500)
		return
	}
	status(w, 200)
}

func (h handlers) clearKey(ctx context.Context, key string) error {
	store := cache.FromContext(ctx)
	return store.Invalidate(ctx, key)
}

func message(w http.ResponseWriter, code int, s string) {
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(code)
	_, _ = w.Write([]byte(s))
}
