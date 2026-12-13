package mutations

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"time"

	"bsb/goapi/internal/cache"
	"bsb/goapi/internal/status/metrics"
)

type channel struct {
	ID   string `json:"authorId"`
	Name string `json:"authorName"`
}
type channelLookup struct {
	gate chan struct{}
	next time.Time
}

func (h handlers) channel(ctx context.Context, video string) channel {
	store := cache.FromContext(ctx)
	key := "video.detail.v2.videoID." + video
	cached := func() channel {
		var result channel
		if raw, err := store.Get(ctx, key); err == nil {
			json.Unmarshal(raw, &result)
		}
		return result
	}
	if result := cached(); result.ID != "" {
		return result
	}
	select {
	case h.lookup.gate <- struct{}{}:
	case <-ctx.Done():
		return channel{}
	}
	defer func() { <-h.lookup.gate }()
	if result := cached(); result.ID != "" {
		return result
	}
	if wait := time.Until(h.lookup.next); wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-timer.C:
		case <-ctx.Done():
			return channel{}
		}
	}
	defer func() { h.lookup.next = time.Now().Add(3 * time.Second) }()
	primary := strings.TrimRight(strings.TrimSpace(text(h.config, "bilibiliApiURL")), "/")
	fallback := strings.TrimRight(strings.TrimSpace(text(h.config, "bilibiliFallbackApiURL")), "/")
	bases := []string{primary}
	if fallback != "" && fallback != primary {
		bases = append(bases, fallback)
	}
	for _, base := range bases {
		req, err := http.NewRequestWithContext(ctx, "GET", base+"/x/web-interface/view?bvid="+url.QueryEscape(video), nil)
		if err != nil {
			continue
		}
		res, err := (&http.Client{Timeout: 20 * time.Second}).Do(req)
		if err != nil {
			continue
		}
		var reply struct {
			Code *int
			Data struct {
				Owner struct {
					Mid  any
					Name string
				}
				Title   string
				Pubdate json.Number
				Pages   []struct {
					CID      any
					Page     int
					Part     string
					Duration float64
				}
			}
		}
		decoder := json.NewDecoder(res.Body)
		decoder.UseNumber()
		err = decoder.Decode(&reply)
		res.Body.Close()
		if err != nil || res.StatusCode != 200 || reply.Code == nil || *reply.Code != 0 || reply.Data.Pages == nil {
			continue
		}
		switch reply.Data.Owner.Mid.(type) {
		case string, json.Number:
		default:
			continue
		}
		ch := channel{fmt.Sprint(reply.Data.Owner.Mid), reply.Data.Owner.Name}
		pages := make([]map[string]any, 0, len(reply.Data.Pages))
		for _, page := range reply.Data.Pages {
			pages = append(pages, map[string]any{"cid": fmt.Sprint(page.CID), "page": page.Page, "part": page.Part, "duration": page.Duration})
		}
		data, err := json.Marshal(map[string]any{"videoId": video, "authorId": ch.ID, "authorName": ch.Name, "published": reply.Data.Pubdate, "title": reply.Data.Title, "page": pages})
		if err == nil {
			store.Set(ctx, key, data, 0)
		}
		return ch
	}
	return channel{}
}

func (h handlers) tempVIP(w http.ResponseWriter, r *http.Request, _ map[string]any) {
	q, err := url.ParseQuery(r.URL.RawQuery)
	target, admin, video := q.Get("userID"), q.Get("adminUserID"), q.Get("channelVideoID")
	enabled := q.Get("enabled") == "true"
	if err != nil || target == "" || admin == "" || (enabled && video == "") || len(q["userID"]) != 1 || len(q["adminUserID"]) != 1 || len(q["channelVideoID"]) > 1 || len(q["enabled"]) > 1 {
		status(w, 400)
		return
	}
	ctx := r.Context()
	if !h.requireVIP(w, ctx, admin, "") {
		return
	}
	var exists bool
	if err = h.db.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM "vipUsers" WHERE "userID"=$1)`, target).Scan(&exists); err != nil {
		status(w, 500)
		return
	}
	if exists {
		status(w, 409)
		return
	}
	started := time.Now().UnixMilli()
	var ch channel
	if enabled {
		ch = h.channel(ctx, video)
		if ch.ID == "" {
			message(w, 404, "No channel found for videoID "+video)
			return
		}
	}
	client := metrics.RedisClient(ctx)
	tx, err := h.db.BeginTx(ctx, &sql.TxOptions{Isolation: sql.LevelSerializable})
	if err != nil {
		status(w, 500)
		return
	}
	defer tx.Rollback()
	schema := "privateDB"
	if h.postgres {
		schema = "private"
	}
	value := 0
	if enabled {
		value = 1
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO `+schema+`."tempVipLog" ("issuerUserID","targetUserID",enabled,"updatedAt") VALUES ($1,$2,$3,$4)`, publicID(admin), target, value, started); err != nil {
		status(w, 500)
		return
	}
	key := "vip.temp." + target
	if client != nil {
		if enabled {
			// Store preserves the TypeScript setEx/get wire format for grants,
			// including when other cached values use compression.
			err = cache.FromContext(ctx).Set(ctx, key, []byte(ch.ID), 24*time.Hour)
		} else {
			err = h.clearKey(ctx, key)
		}
	}
	if err != nil {
		status(w, 500)
		return
	}
	if err = tx.Commit(); err != nil {
		if enabled && client != nil {
			client.Eval(context.WithoutCancel(ctx), `if redis.call('GET',KEYS[1]) == ARGV[1] then return redis.call('DEL',KEYS[1]) end`, []string{key}, ch.ID)
		}
		status(w, 500)
		return
	}
	if enabled {
		message(w, 200, "Temp VIP added on channel "+ch.Name)
	} else {
		message(w, 200, "Temp VIP removed")
	}
}
